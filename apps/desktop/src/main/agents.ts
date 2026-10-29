import fs from "node:fs";
import path from "node:path";
import { resolveLaunch } from "./gateway";
import { log } from "./log";

/**
 * Internal agents dragon-task-orchestrator needs in agents.list. Its decompose/classify/summarize
 * calls take their instructions only from systemPromptOverride, so the plugin's prompts/*.md are
 * the source to copy into the config (see extensions/dragon-task-orchestrator/README.md).
 */
const REQUIRED_AGENTS = [
  { id: "dt-decomposer", file: "decompose.md" },
  { id: "dt-classifier", file: "domain-classify.md" },
  { id: "dt-summarizer", file: "summarize.md" },
] as const;

/** Built plugin output: dist/extensions/<id>/prompts, in both the repo checkout and the packaged app. */
function promptsDir(): string {
  const { cwd } = resolveLaunch();
  return path.join(cwd, "dist", "extensions", "dragon-task-orchestrator", "prompts");
}

function readPrompt(dir: string, file: string): string | undefined {
  try {
    const text = fs.readFileSync(path.join(dir, file), "utf8").trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Adds the internal agents missing from cfg.agents.list; existing entries are never modified.
 *
 * The gateway treats the first list entry as the default agent unless one is marked default, and
 * an empty list means the built-in "main". Putting only dt-* agents into an empty list would make
 * dt-decomposer the default, so in that case "main" is written first and marked default.
 */
export function ensureRequiredAgents(cfg: Record<string, any>, dir = promptsDir()): string[] {
  const prompts = new Map<string, string>();
  for (const { id, file } of REQUIRED_AGENTS) {
    const text = readPrompt(dir, file);
    if (text) {
      prompts.set(id, text);
    } else {
      log(`agents: prompt ${file} not found or empty under ${dir}; ${id} was not added`);
    }
  }

  const existing: any[] = Array.isArray(cfg.agents?.list) ? cfg.agents.list : [];
  const existingIds = new Set(existing.map((a) => (typeof a?.id === "string" ? a.id : "")));
  const missing = REQUIRED_AGENTS.filter(({ id }) => !existingIds.has(id) && prompts.has(id));
  if (missing.length === 0) {
    return [];
  }

  cfg.agents ??= {};
  const list: any[] = Array.isArray(cfg.agents.list) ? cfg.agents.list : [];
  if (list.length === 0) {
    list.push({ id: "main", default: true });
  }
  for (const { id } of missing) {
    list.push({ id, systemPromptOverride: prompts.get(id), tools: { deny: ["*"] } });
  }
  cfg.agents.list = list;
  return missing.map((m) => m.id);
}
