import fs from "node:fs";
import path from "node:path";
import { readConfig } from "./config";
import { detectGenieX, type GenieXState } from "./geniex";
import { log } from "./log";

const GENIEX_ID = "geniex";
const MANAGER_ID = "geniex-manager";
const PROVIDER_PREFIX = "geniex/";
const COMPUTE_UNITS = ["cpu", "gpu", "npu", "hybrid"] as const;
const MAX_MODELS = 200;

export interface ModelSettings {
  compute?: string;
  contextSize?: number;
  gpuLayers?: number;
  specDraftModel?: string;
  specDraftTokens?: number;
  specDraftMin?: number;
  specDraftPMin?: number;
}

export interface ModelRow {
  /** The key stored under geniex.config.models (name or name:precision, no provider prefix). */
  key: string;
  /** The agents.defaults.models reference this row came from, when it has one. */
  ref: string | null;
  settings: ModelSettings;
  /** True when the settings come from a bare-name entry that covers this precision. */
  inheritedFromBareName: boolean;
}

export interface LocalModelState {
  /** Both plugins explicitly enabled. */
  enabled: boolean;
  /** One enabled and the other not, so the toggle cannot show a single honest state. */
  partial: boolean;
  blockedByAllowlist: boolean;
  genieX: GenieXState;
  rows: ModelRow[];
}

const FIELDS: (keyof ModelSettings)[] = [
  "compute",
  "contextSize",
  "gpuLayers",
  "specDraftModel",
  "specDraftTokens",
  "specDraftMin",
  "specDraftPMin",
];

function pickSettings(raw: unknown): ModelSettings {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: ModelSettings = {};
  for (const f of FIELDS) {
    const v = o[f];
    if (f === "compute" || f === "specDraftModel") {
      if (typeof v === "string" && v.trim()) (out as any)[f] = v.trim();
    } else if (typeof v === "number" && Number.isFinite(v)) {
      (out as any)[f] = v;
    }
  }
  return out;
}

/** Same lookup the geniex plugin uses: exact name:precision first, then the bare name before the last ':'. */
function findKey(models: Record<string, unknown>, modelId: string): { key: string; bare: boolean } | null {
  if (modelId in models) {
    return { key: modelId, bare: false };
  }
  const sep = modelId.lastIndexOf(":");
  if (sep > 0 && modelId.slice(0, sep) in models) {
    return { key: modelId.slice(0, sep), bare: true };
  }
  return null;
}

export function readLocalModelState(configPath: string): LocalModelState | string {
  const cfg = readConfig(configPath);
  if (!cfg) {
    return "无法读取配置文件";
  }
  const entries = cfg.plugins?.entries ?? {};
  const gx = entries[GENIEX_ID];
  const mg = entries[MANAGER_ID];
  const gxOn = gx?.enabled === true;
  const mgOn = mg?.enabled === true;
  const allow: unknown = cfg.plugins?.allow;
  const blocked = Array.isArray(allow) && allow.length > 0 && !(allow.includes(GENIEX_ID) && allow.includes(MANAGER_ID));

  const models: Record<string, unknown> =
    gx?.config?.models && typeof gx.config.models === "object" ? gx.config.models : {};
  const refs = Object.keys(cfg.agents?.defaults?.models ?? {})
    .filter((r) => r.toLowerCase().startsWith(PROVIDER_PREFIX))
    .sort();

  const rows: ModelRow[] = [];
  const usedKeys = new Set<string>();
  for (const ref of refs) {
    const id = ref.slice(PROVIDER_PREFIX.length).trim();
    const hit = findKey(models, id);
    if (hit) {
      usedKeys.add(hit.key);
      rows.push({ key: hit.key, ref, settings: pickSettings(models[hit.key]), inheritedFromBareName: hit.bare });
    } else {
      rows.push({ key: id, ref, settings: {}, inheritedFromBareName: false });
    }
  }
  // Settings that no agents.defaults.models reference points at are still configuration worth showing.
  for (const key of Object.keys(models)) {
    if (!usedKeys.has(key)) {
      rows.push({ key, ref: null, settings: pickSettings(models[key]), inheritedFromBareName: false });
    }
  }

  return { enabled: gxOn && mgOn, partial: gxOn !== mgOn, blockedByAllowlist: blocked, genieX: detectGenieX(), rows };
}

export interface LocalModelInput {
  enabled: boolean;
  /** Keyed by the settings key; a row with no values is removed from the config. */
  models: { key: string; settings: Record<string, unknown> }[];
}
export type ParseResult = { ok: true; value: LocalModelInput } | { ok: false; error: string };

function intIn(raw: unknown, label: string, min: number, max: number): number | undefined | string {
  if (raw === null || raw === undefined || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return `${label}: must be a whole number from ${min} to ${max}`;
  return n;
}

/** Validates untrusted renderer input against the rules the geniex plugin itself applies. */
export function parseLocalModelInput(raw: unknown): ParseResult {
  const o = (raw ?? {}) as Record<string, any>;
  if (!Array.isArray(o.models) || o.models.length > MAX_MODELS) {
    return { ok: false, error: "Invalid model list" };
  }
  const models: LocalModelInput["models"] = [];
  const seen = new Set<string>();
  for (const m of o.models) {
    const key = typeof m?.key === "string" ? m.key.trim() : "";
    if (!key || /\s/.test(key) || key.length > 300) {
      return { ok: false, error: `Invalid model key "${String(m?.key ?? "").slice(0, 60)}"` };
    }
    if (seen.has(key)) return { ok: false, error: `Duplicate model key: ${key}` };
    seen.add(key);
    const s = (m.settings ?? {}) as Record<string, unknown>;
    const label = `Model ${key}`;
    const clean: Record<string, unknown> = {};

    const compute = typeof s.compute === "string" ? s.compute.trim() : "";
    if (compute) {
      if (!(COMPUTE_UNITS as readonly string[]).includes(compute)) {
        return { ok: false, error: `${label}: compute must be one of ${COMPUTE_UNITS.join(", ")}` };
      }
      clean.compute = compute;
    }
    // Same floors as normalizeGenieXModelSettings: positive for sizes/tokens, -1 or more for GPU layers.
    for (const [f, min] of [["contextSize", 1], ["gpuLayers", -1]] as const) {
      const v = intIn(s[f], `${label} ${f}`, min, 10_000_000);
      if (typeof v === "string") return { ok: false, error: v };
      if (v !== undefined) clean[f] = v;
    }
    const draft = typeof s.specDraftModel === "string" ? s.specDraftModel.trim() : "";
    if (draft) {
      if (/\s/.test(draft) || draft.length > 300) {
        return { ok: false, error: `${label}: specDraftModel must not contain whitespace` };
      }
      clean.specDraftModel = draft;
      // The plugin drops these three without a draft model, so they are only kept alongside one.
      for (const f of ["specDraftTokens", "specDraftMin"] as const) {
        const v = intIn(s[f], `${label} ${f}`, 1, 10_000);
        if (typeof v === "string") return { ok: false, error: v };
        if (v !== undefined) clean[f] = v;
      }
      const p = s.specDraftPMin;
      if (p !== null && p !== undefined && p !== "") {
        const n = typeof p === "number" ? p : Number(p);
        if (!Number.isFinite(n) || n <= 0 || n > 1) {
          return { ok: false, error: `${label}: specDraftPMin must be greater than 0 and at most 1` };
        }
        clean.specDraftPMin = n;
      }
    }
    models.push({ key, settings: clean });
  }
  return { ok: true, value: { enabled: o.enabled === true, models } };
}

export type SaveResult = { ok: true } | { ok: false; error: string };

export function saveLocalModelSettings(configPath: string, input: LocalModelInput): SaveResult {
  const cfg = readConfig(configPath);
  if (!cfg) {
    return { ok: false, error: "无法读取配置文件，未做任何修改" };
  }
  cfg.plugins ??= {};
  cfg.plugins.entries ??= {};
  const entries = cfg.plugins.entries;

  // Always an explicit true/false: removing the key would let the auto-enable probe turn
  // the plugins back on whenever GenieX is installed, so "off" could never stick.
  for (const id of [GENIEX_ID, MANAGER_ID]) {
    const e = (entries[id] ??= {});
    e.enabled = input.enabled;
  }

  // Replace the models map with what the form shows; geniex.config keys the form does not manage
  // (includeModels) are left alone.
  const gx = entries[GENIEX_ID];
  gx.config = gx.config && typeof gx.config === "object" ? gx.config : {};
  const next: Record<string, unknown> = {};
  for (const m of input.models) {
    if (Object.keys(m.settings).length > 0) next[m.key] = m.settings;
  }
  if (Object.keys(next).length > 0) {
    gx.config.models = next;
  } else {
    delete gx.config.models;
  }
  if (Object.keys(gx.config).length === 0) delete gx.config;

  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  } catch (err) {
    log(`local-model: write failed: ${String(err)}`);
    return { ok: false, error: `写入配置文件失败：${String(err)}` };
  }
  log(`local model settings saved (enabled=${input.enabled}, models=${Object.keys(next).length})`);
  return { ok: true };
}
