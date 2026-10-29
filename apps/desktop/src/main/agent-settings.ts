import fs from "node:fs";
import path from "node:path";
import { readConfig } from "./config";
import { log } from "./log";
import { INTERNAL_AGENT_IDS } from "./orchestrator";

const PLUGIN_ID = "dragon-task-orchestrator";
// Lowercase letters, digits and hyphens, like the Provider ID rule.
const AGENT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const TOOL_PROFILES = ["minimal", "coding", "messaging", "full"] as const;
const MAX_AGENTS = 100;
const MAX_PROMPT = 200_000;
const MAX_LIST_ITEMS = 200;

export interface AgentView {
  id: string;
  internal: boolean;
  systemPromptOverride: string;
  /** model.primary, or the plain string form of model. */
  model: string;
  skills: string[];
  toolsProfile: string;
  toolsAllow: string[];
  toolsDeny: string[];
  /** True when the entry carries keys this form does not edit; they are kept as they are. */
  hasOtherSettings: boolean;
  /** True when model/tools use a shape the form cannot represent faithfully. */
  readOnlyReason?: string;
}

export interface AgentSettingsState {
  agents: AgentView[];
  /** provider/modelId references offered in the model picker. */
  modelChoices: string[];
  /** plugins.entries.<orchestrator>.config.defaultAgentId, if set. */
  orchestratorDefaultAgentId: string | null;
}

const EDITED_KEYS = new Set(["id", "systemPromptOverride", "model", "skills", "tools"]);

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function viewOf(entry: any): AgentView {
  const id = typeof entry?.id === "string" ? entry.id.trim() : "";
  const model = entry?.model;
  const tools = entry?.tools && typeof entry.tools === "object" ? entry.tools : {};
  // Anything beyond profile/allow/deny inside tools (elevated, exec, fs, byProvider, ...) is preserved on save.
  const extraTools = Object.keys(tools).some((k) => !["profile", "allow", "deny"].includes(k));
  const modelIsComplex = model && typeof model === "object" && Object.keys(model).some((k) => k !== "primary");
  return {
    id,
    internal: (INTERNAL_AGENT_IDS as readonly string[]).includes(id),
    systemPromptOverride: typeof entry?.systemPromptOverride === "string" ? entry.systemPromptOverride : "",
    model: typeof model === "string" ? model : typeof model?.primary === "string" ? model.primary : "",
    skills: stringList(entry?.skills),
    toolsProfile: typeof tools.profile === "string" ? tools.profile : "",
    toolsAllow: stringList(tools.allow),
    toolsDeny: stringList(tools.deny),
    hasOtherSettings: Object.keys(entry ?? {}).some((k) => !EDITED_KEYS.has(k)) || extraTools || !!modelIsComplex,
  };
}

export function readAgentSettings(configPath: string): AgentSettingsState | string {
  const cfg = readConfig(configPath);
  if (!cfg) {
    return "无法读取配置文件";
  }
  const list: any[] = Array.isArray(cfg.agents?.list) ? cfg.agents.list : [];
  const refs = new Set<string>();
  for (const [pid, p] of Object.entries((cfg.models?.providers ?? {}) as Record<string, any>)) {
    for (const m of Array.isArray(p?.models) ? p.models : []) {
      if (typeof m?.id === "string") {
        refs.add(`${pid}/${m.id}`);
      }
    }
  }
  for (const ref of Object.keys(cfg.agents?.defaults?.models ?? {})) {
    refs.add(ref);
  }
  const df = cfg.plugins?.entries?.[PLUGIN_ID]?.config?.defaultAgentId;
  return {
    agents: list.filter((e) => e && typeof e === "object").map(viewOf),
    modelChoices: [...refs].sort(),
    orchestratorDefaultAgentId: typeof df === "string" && df.trim() ? df.trim() : null,
  };
}

export interface AgentInput {
  id: string;
  systemPromptOverride: string;
  model: string;
  skills: string[];
  toolsProfile: string;
  toolsAllow: string[];
  toolsDeny: string[];
}

export interface AgentSettingsInput {
  agents: AgentInput[];
  /** When the orchestrator's default agent is removed, the id to use instead. */
  newOrchestratorDefault: string | null;
}

export type ParseResult = { ok: true; value: AgentSettingsInput } | { ok: false; error: string };

function cleanList(raw: unknown, label: string): string[] | string {
  if (!Array.isArray(raw)) {
    return `${label}: must be a list`;
  }
  if (raw.length > MAX_LIST_ITEMS) {
    return `${label}: too many entries`;
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return `${label}: entries must be text`;
    }
    const t = item.trim();
    if (!t) {
      continue;
    }
    if (/\s/.test(t) || t.length > 200) {
      return `${label}: "${t.slice(0, 40)}" must not contain whitespace`;
    }
    if (!out.includes(t)) {
      out.push(t);
    }
  }
  return out;
}

/** Validates untrusted renderer input. */
export function parseAgentSettingsInput(raw: unknown): ParseResult {
  const o = (raw ?? {}) as Record<string, any>;
  if (!Array.isArray(o.agents) || o.agents.length > MAX_AGENTS) {
    return { ok: false, error: "Invalid agent list" };
  }
  const agents: AgentInput[] = [];
  const seen = new Set<string>();
  for (const [i, a] of o.agents.entries()) {
    const id = typeof a?.id === "string" ? a.id.trim() : "";
    const label = id ? `Agent "${id}"` : `Agent ${i + 1}`;
    if (!AGENT_ID_RE.test(id)) {
      return { ok: false, error: `${label}: ID is required; use lowercase letters, digits and hyphens` };
    }
    if (seen.has(id)) {
      return { ok: false, error: `Duplicate agent ID: ${id}` };
    }
    seen.add(id);
    const prompt = typeof a.systemPromptOverride === "string" ? a.systemPromptOverride : "";
    if (prompt.length > MAX_PROMPT) {
      return { ok: false, error: `${label}: system prompt is too long` };
    }
    const model = typeof a.model === "string" ? a.model.trim() : "";
    if (model && (/\s/.test(model) || model.length > 300)) {
      return { ok: false, error: `${label}: model must not contain whitespace` };
    }
    const profile = typeof a.toolsProfile === "string" ? a.toolsProfile : "";
    if (profile && !(TOOL_PROFILES as readonly string[]).includes(profile)) {
      return { ok: false, error: `${label}: tools profile must be one of ${TOOL_PROFILES.join(", ")}` };
    }
    const skills = cleanList(a.skills, `${label} skills`);
    const allow = cleanList(a.toolsAllow, `${label} allowed tools`);
    const deny = cleanList(a.toolsDeny, `${label} denied tools`);
    for (const r of [skills, allow, deny]) {
      if (typeof r === "string") {
        return { ok: false, error: r };
      }
    }
    agents.push({
      id,
      systemPromptOverride: prompt,
      model,
      skills: skills as string[],
      toolsProfile: profile,
      toolsAllow: allow as string[],
      toolsDeny: deny as string[],
    });
  }
  const nd = typeof o.newOrchestratorDefault === "string" && o.newOrchestratorDefault.trim() ? o.newOrchestratorDefault.trim() : null;
  return { ok: true, value: { agents, newOrchestratorDefault: nd } };
}

export interface SaveOutcome {
  ok: true;
  /** Orchestrator descriptions removed because their agent was deleted. */
  removedDescriptions: string[];
  /** True when the orchestrator's defaultAgentId was repointed. */
  defaultAgentChanged: boolean;
}
export type SaveResult = SaveOutcome | { ok: false; error: string };

/** Writes only the keys the form manages; every other key of an existing entry is kept as it is. */
function applyAgent(entry: Record<string, any>, a: AgentInput): void {
  const set = (key: string, value: unknown, empty: boolean) => {
    if (empty) {
      delete entry[key];
    } else {
      entry[key] = value;
    }
  };
  set("systemPromptOverride", a.systemPromptOverride, !a.systemPromptOverride.trim());
  set("skills", a.skills, a.skills.length === 0);

  // model: keep fallbacks and any other key when the entry already used the object form.
  if (!a.model) {
    delete entry.model;
  } else if (entry.model && typeof entry.model === "object") {
    entry.model = { ...entry.model, primary: a.model };
  } else {
    entry.model = { primary: a.model };
  }

  // tools: only profile/allow/deny are managed; elevated, exec, fs, byProvider ... stay.
  const tools = entry.tools && typeof entry.tools === "object" ? entry.tools : {};
  if (a.toolsProfile) tools.profile = a.toolsProfile; else delete tools.profile;
  if (a.toolsAllow.length > 0) tools.allow = a.toolsAllow; else delete tools.allow;
  if (a.toolsDeny.length > 0) tools.deny = a.toolsDeny; else delete tools.deny;
  if (Object.keys(tools).length > 0) entry.tools = tools; else delete entry.tools;
}

export function saveAgentSettings(configPath: string, input: AgentSettingsInput): SaveResult {
  const cfg = readConfig(configPath);
  if (!cfg) {
    return { ok: false, error: "无法读取配置文件，未做任何修改" };
  }
  const existing: any[] = Array.isArray(cfg.agents?.list) ? cfg.agents.list : [];
  const byId = new Map<string, any>();
  for (const e of existing) {
    if (e && typeof e.id === "string") byId.set(e.id.trim(), e);
  }

  // dt-* agents are read-only here: they cannot be added, changed or removed.
  const internal = INTERNAL_AGENT_IDS as readonly string[];
  const submittedIds = new Set(input.agents.map((a) => a.id));
  for (const a of input.agents) {
    if (internal.includes(a.id) || a.id.startsWith("dt-")) {
      return { ok: false, error: `"${a.id}" is reserved for the orchestrator's internal agents` };
    }
  }
  for (const id of internal) {
    if (byId.has(id) && submittedIds.has(id)) {
      return { ok: false, error: `"${id}" is managed by the orchestrator and cannot be edited here` };
    }
  }

  // Result order: untouched entries (internal agents and anything unreadable) keep their place, edited agents keep theirs.
  const next: any[] = [];
  for (const e of existing) {
    const id = typeof e?.id === "string" ? e.id.trim() : "";
    if (!e || typeof e !== "object" || !id || internal.includes(id)) {
      next.push(e);
      continue;
    }
    const edited = input.agents.find((a) => a.id === id);
    if (!edited) {
      continue; // removed by the user
    }
    applyAgent(e, edited);
    next.push(e);
  }
  for (const a of input.agents) {
    if (!byId.has(a.id)) {
      const entry: Record<string, any> = { id: a.id };
      applyAgent(entry, a);
      next.push(entry);
    }
  }

  const removed = [...byId.keys()].filter((id) => !internal.includes(id) && !submittedIds.has(id));

  // Keep exactly one agent marked default if one was marked before; refuse to leave the list without a default candidate.
  const remainingBusiness = next.filter((e) => e && typeof e.id === "string" && !internal.includes(e.id.trim()));
  if (remainingBusiness.length === 0 && removed.length > 0) {
    return { ok: false, error: "At least one non-internal agent must remain" };
  }
  if (next.some((e) => e?.default === true) === false && existing.some((e) => e?.default === true)) {
    const first = remainingBusiness[0];
    if (first) first.default = true;
  }

  cfg.agents ??= {};
  cfg.agents.list = next;

  // Orchestrator follow-up: drop descriptions of removed agents, and repoint defaultAgentId if it was removed.
  const entry = cfg.plugins?.entries?.[PLUGIN_ID];
  const pc = entry?.config && typeof entry.config === "object" ? entry.config : null;
  const removedDescriptions: string[] = [];
  let defaultAgentChanged = false;
  if (pc) {
    if (pc.agentDescriptions && typeof pc.agentDescriptions === "object") {
      for (const id of removed) {
        if (id in pc.agentDescriptions) {
          delete pc.agentDescriptions[id];
          removedDescriptions.push(id);
        }
      }
      if (Object.keys(pc.agentDescriptions).length === 0) delete pc.agentDescriptions;
    }
    const df = typeof pc.defaultAgentId === "string" ? pc.defaultAgentId.trim() : "";
    if (df && removed.includes(df)) {
      const replacement = input.newOrchestratorDefault;
      if (!replacement || !remainingBusiness.some((e) => e.id.trim() === replacement)) {
        return { ok: false, error: `"${df}" is the orchestrator's default agent; choose a new default before deleting it` };
      }
      pc.defaultAgentId = replacement;
      defaultAgentChanged = true;
    }
  }

  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  } catch (err) {
    log(`agent-settings: write failed: ${String(err)}`);
    return { ok: false, error: `写入配置文件失败：${String(err)}` };
  }
  log(`agent settings saved: ${next.length} agent(s), removed=[${removed.join(",")}]`);
  return { ok: true, removedDescriptions, defaultAgentChanged };
}
