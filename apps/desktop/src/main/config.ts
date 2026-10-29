import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ConfigProblem = "missing" | "unreadable" | "no-provider";

export interface ConfigStatus {
  path: string;
  ok: boolean;
  problem?: ConfigProblem;
}

function expandHome(input: string): string {
  return input.startsWith("~") ? path.join(os.homedir(), input.slice(1)) : path.resolve(input);
}

/**
 * Mirrors the gateway's resolution order in src/config/paths.ts
 * (OPENCLAW_CONFIG_PATH, then OPENCLAW_STATE_DIR, then ~/.openclaw).
 * The legacy ~/.clawdbot location and OPENCLAW_HOME are intentionally not handled.
 */
export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const configOverride = env.OPENCLAW_CONFIG_PATH?.trim();
  if (configOverride) {
    return expandHome(configOverride);
  }
  const stateOverride = env.OPENCLAW_STATE_DIR?.trim();
  const stateDir = stateOverride ? expandHome(stateOverride) : path.join(os.homedir(), ".openclaw");
  return path.join(stateDir, "openclaw.json");
}

/** Returns the parsed config, or null when the file is missing or not valid JSON. */
export function readConfig(configPath: string): Record<string, any> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, any>) : null;
  } catch {
    return null;
  }
}

/** A provider counts as configured as soon as models.providers has an entry; contents are not validated. */
export function checkConfig(configPath = resolveConfigPath()): ConfigStatus {
  if (!fs.existsSync(configPath)) {
    return { path: configPath, ok: false, problem: "missing" };
  }
  const cfg = readConfig(configPath);
  if (!cfg) {
    return { path: configPath, ok: false, problem: "unreadable" };
  }
  const providers = cfg.models?.providers;
  if (!providers || typeof providers !== "object" || Object.keys(providers).length === 0) {
    return { path: configPath, ok: false, problem: "no-provider" };
  }
  return { path: configPath, ok: true };
}
