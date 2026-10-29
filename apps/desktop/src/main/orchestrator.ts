import fs from "node:fs";
import path from "node:path";
import { readConfig } from "./config";
import { log } from "./log";

const PLUGIN_ID = "dragon-task-orchestrator";
/** The plugin's internal agents; they must exist in agents.list but are never routable domains. */
export const INTERNAL_AGENT_IDS = ["dt-decomposer", "dt-classifier", "dt-summarizer"] as const;

export interface IntField {
  key: string;
  min: number;
  max: number;
}

/** Ranges copied from the plugin's configSchema (extensions/dragon-task-orchestrator/src/config-schema.ts). */
export const INT_FIELDS: IntField[] = [
  { key: "maxSubtasks", min: 2, max: 16 },
  { key: "maxPromptChars", min: 200, max: 100000 },
  { key: "maxDescriptionChars", min: 100, max: 50000 },
  { key: "maxContextChars", min: 100, max: 50000 },
  { key: "maxFinalReplyChars", min: 500, max: 100000 },
  { key: "maxTotalSummaryChars", min: 500, max: 100000 },
  { key: "maxDepsPerSubtask", min: 1, max: 16 },
  { key: "maxNoticeItems", min: 1, max: 100 },
  { key: "maxDelegationHops", min: 1, max: 10 },
  { key: "subtaskTimeoutMs", min: 1000, max: 3600000 },
  { key: "maxVerifyRetries", min: 0, max: 10 },
  { key: "maxVerifyChars", min: 500, max: 200000 },
];
const PRD_TIMEOUT = { min: 1000, max: 3600000 };
const PRD_ROUNDS = { min: 0, max: 10 };

export interface OrchestratorState {
  /** plugins.entries.<id>.enabled === true AND config.enabled === true. */
  enabled: boolean;
  /** Only the keys present in the file; absent keys mean "plugin default". */
  config: Record<string, any>;
  /** Non-internal agents from agents.list, as candidates for defaultAgentId and descriptions. */
  agents: { id: string; hasDescription: boolean }[];
  /** Which of the three required internal agents are present. */
  internalAgents: { id: string; present: boolean }[];
  /** True when the gateway's plugins.allow is non-empty and does not list this plugin. */
  blockedByAllowlist: boolean;
}

export function readOrchestratorState(configPath: string): OrchestratorState | string {
  const cfg = readConfig(configPath);
  if (!cfg) {
    return "无法读取配置文件";
  }
  const entry = cfg.plugins?.entries?.[PLUGIN_ID];
  const pluginConfig = entry?.config && typeof entry.config === "object" ? entry.config : {};
  const list: any[] = Array.isArray(cfg.agents?.list) ? cfg.agents.list : [];
  const ids = list.map((a) => (typeof a?.id === "string" ? a.id.trim() : "")).filter(Boolean);
  const allow: unknown = cfg.plugins?.allow;
  return {
    enabled: entry?.enabled === true && pluginConfig.enabled === true,
    config: pluginConfig,
    agents: ids
      .filter((id) => !(INTERNAL_AGENT_IDS as readonly string[]).includes(id))
      .map((id) => ({ id, hasDescription: typeof pluginConfig.agentDescriptions?.[id] === "string" })),
    internalAgents: INTERNAL_AGENT_IDS.map((id) => ({ id, present: ids.includes(id) })),
    blockedByAllowlist: Array.isArray(allow) && allow.length > 0 && !allow.includes(PLUGIN_ID),
  };
}

export interface OrchestratorInput {
  enabled: boolean;
  /** Field values the user set; a key that is absent or null is removed so the plugin default applies. */
  fields: Record<string, unknown>;
  prdConfirmation: Record<string, unknown>;
  agentDescriptions: Record<string, string>;
  logging: boolean | null;
  defaultAgentId: string | null;
}

export type ParseResult = { ok: true; value: OrchestratorInput } | { ok: false; error: string };

function intInRange(raw: unknown, label: string, min: number, max: number): number | null | string {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    return `${label}: must be an integer between ${min} and ${max}`;
  }
  return n;
}

/** Validates untrusted renderer input against the plugin's schema ranges. */
export function parseOrchestratorInput(raw: unknown): ParseResult {
  const o = (raw ?? {}) as Record<string, any>;
  const fields: Record<string, unknown> = {};
  for (const f of INT_FIELDS) {
    const v = intInRange(o.fields?.[f.key], f.key, f.min, f.max);
    if (typeof v === "string") {
      return { ok: false, error: v };
    }
    if (v !== null) {
      fields[f.key] = v;
    }
  }

  const prdRaw = (o.prdConfirmation ?? {}) as Record<string, any>;
  const prd: Record<string, unknown> = {};
  if (typeof prdRaw.enabled === "boolean") {
    prd.enabled = prdRaw.enabled;
  }
  const timeout = intInRange(prdRaw.timeoutMs, "prdConfirmation.timeoutMs", PRD_TIMEOUT.min, PRD_TIMEOUT.max);
  if (typeof timeout === "string") {
    return { ok: false, error: timeout };
  }
  if (timeout !== null) {
    prd.timeoutMs = timeout;
  }
  const rounds = intInRange(prdRaw.maxAdjustRounds, "prdConfirmation.maxAdjustRounds", PRD_ROUNDS.min, PRD_ROUNDS.max);
  if (typeof rounds === "string") {
    return { ok: false, error: rounds };
  }
  if (rounds !== null) {
    prd.maxAdjustRounds = rounds;
  }
  if (prdRaw.onTimeout === "proceed" || prdRaw.onTimeout === "cancel") {
    prd.onTimeout = prdRaw.onTimeout;
  } else if (prdRaw.onTimeout !== undefined && prdRaw.onTimeout !== null && prdRaw.onTimeout !== "") {
    return { ok: false, error: 'prdConfirmation.onTimeout: must be "proceed" or "cancel"' };
  }

  const descriptions: Record<string, string> = {};
  for (const [id, text] of Object.entries((o.agentDescriptions ?? {}) as Record<string, unknown>)) {
    if (typeof text !== "string") {
      return { ok: false, error: `agentDescriptions.${id}: must be text` };
    }
    if (text.trim()) {
      descriptions[id] = text.trim();
    }
  }

  const defaultAgentId = typeof o.defaultAgentId === "string" && o.defaultAgentId.trim() ? o.defaultAgentId.trim() : null;
  const logging = typeof o.logging === "boolean" ? o.logging : null;

  return {
    ok: true,
    value: { enabled: o.enabled === true, fields, prdConfirmation: prd, agentDescriptions: descriptions, logging, defaultAgentId },
  };
}

/**
 * Applies the input to the plugin's entry. Keys the form does not manage (localModel,
 * classifierProvider/Model, ...) are left exactly as they are.
 */
export function applyOrchestratorInput(cfg: Record<string, any>, input: OrchestratorInput): void {
  cfg.plugins ??= {};
  cfg.plugins.entries ??= {};
  const entry = (cfg.plugins.entries[PLUGIN_ID] ??= {});
  entry.config = entry.config && typeof entry.config === "object" ? entry.config : {};
  const c = entry.config as Record<string, any>;

  // Two layers: the gateway loads the plugin, and the plugin only registers its hooks when its own flag is set.
  entry.enabled = input.enabled;
  c.enabled = input.enabled;

  for (const f of INT_FIELDS) {
    if (f.key in input.fields) {
      c[f.key] = input.fields[f.key];
    } else {
      delete c[f.key];
    }
  }
  if (input.logging === null) {
    delete c.logging;
  } else {
    c.logging = input.logging;
  }
  if (input.defaultAgentId === null) {
    delete c.defaultAgentId;
  } else {
    c.defaultAgentId = input.defaultAgentId;
  }

  // Merge into the existing object so a prdConfirmation key the form never shows survives.
  const prd = c.prdConfirmation && typeof c.prdConfirmation === "object" ? c.prdConfirmation : {};
  for (const k of ["enabled", "timeoutMs", "onTimeout", "maxAdjustRounds"]) {
    if (k in input.prdConfirmation) {
      prd[k] = input.prdConfirmation[k];
    } else {
      delete prd[k];
    }
  }
  if (Object.keys(prd).length > 0) {
    c.prdConfirmation = prd;
  } else {
    delete c.prdConfirmation;
  }

  if (Object.keys(input.agentDescriptions).length > 0) {
    c.agentDescriptions = input.agentDescriptions;
  } else {
    delete c.agentDescriptions;
  }
}

export type SaveResult = { ok: true } | { ok: false; error: string };

export function saveOrchestratorSettings(configPath: string, input: OrchestratorInput): SaveResult {
  const cfg = readConfig(configPath);
  if (!cfg) {
    return { ok: false, error: "无法读取配置文件，未做任何修改" };
  }
  applyOrchestratorInput(cfg, input);
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  } catch (err) {
    log(`orchestrator: write failed: ${String(err)}`);
    return { ok: false, error: `写入配置文件失败：${String(err)}` };
  }
  log(`orchestrator settings saved (enabled=${input.enabled})`);
  return { ok: true };
}
