import { spawn } from "node:child_process";
import fs from "node:fs";
import { ensureRequiredAgents } from "./agents";
import { readConfig } from "./config";
import { resolveLaunch } from "./gateway";
import { log } from "./log";

export interface ModelInput {
  modelId: string;
  contextWindow: number;
}

export interface ProviderInput {
  providerId: string;
  baseUrl: string;
  apiKey: string;
  models: ModelInput[];
}

export interface SetupInput {
  providers: ProviderInput[];
  /** Index of the provider that owns the primary model, and that model's index inside it. */
  primary: { provider: number; model: number };
}

export type SetupResult = { ok: true } | { ok: false; error: string };

const ONBOARD_TIMEOUT_MS = 5 * 60_000;
const BINDS = new Set(["loopback", "tailnet", "lan", "auto", "custom"]);
const TAILSCALE_MODES = new Set(["off", "serve", "funnel"]);
/** Same floor the gateway enforces (src/agents/context-window-guard.ts). */
const CONTEXT_WINDOW_MIN = 16_000;
const CONTEXT_WINDOW_MAX = 100_000_000;
const MAX_PROVIDERS = 20;
const MAX_MODELS_PER_PROVIDER = 50;

// Mirrors onboard's normalizeEndpointId: lowercase letters, digits and hyphens only.
const PROVIDER_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

function parseModel(raw: unknown, label: string): ModelInput | string {
  const m = (raw ?? {}) as Record<string, unknown>;
  const modelId = typeof m.modelId === "string" ? m.modelId.trim() : "";
  if (!modelId || modelId.length > 200 || /[\s\u0000-\u001f]/.test(modelId)) {
    return `${label}：模型 ID 不能为空，且不能包含空白字符`;
  }
  const cw = typeof m.contextWindow === "number" ? m.contextWindow : Number(m.contextWindow);
  if (!Number.isInteger(cw) || cw < CONTEXT_WINDOW_MIN || cw > CONTEXT_WINDOW_MAX) {
    return `${label}（${modelId}）：上下文窗口必须是不小于 ${CONTEXT_WINDOW_MIN} 的整数`;
  }
  return { modelId, contextWindow: cw };
}

function parseProvider(raw: unknown, index: number): ProviderInput | string {
  const p = (raw ?? {}) as Record<string, unknown>;
  const label = `Provider ${index + 1}`;
  const providerId = typeof p.providerId === "string" ? p.providerId.trim() : "";
  const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl.trim() : "";
  const apiKey = typeof p.apiKey === "string" ? p.apiKey.trim() : "";

  if (!PROVIDER_ID_RE.test(providerId)) {
    return `${label}：Provider ID 必填，只能包含小写字母、数字和连字符，且不能以连字符开头或结尾`;
  }
  try {
    const url = new URL(baseUrl);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || baseUrl.length > 2048) {
      return `${label}（${providerId}）：Base URL 必须是 http 或 https 地址`;
    }
  } catch {
    return `${label}（${providerId}）：Base URL 格式不正确`;
  }
  if (apiKey.length > 4096 || /[\u0000-\u001f]/.test(apiKey)) {
    return `${label}（${providerId}）：API Key 含有非法字符或过长`;
  }
  if (!Array.isArray(p.models) || p.models.length === 0) {
    return `${label}（${providerId}）：至少需要配置一个模型`;
  }
  if (p.models.length > MAX_MODELS_PER_PROVIDER) {
    return `${label}（${providerId}）：模型数量过多`;
  }
  const models: ModelInput[] = [];
  const seen = new Set<string>();
  for (const rawModel of p.models) {
    const model = parseModel(rawModel, `${label}（${providerId}）`);
    if (typeof model === "string") {
      return model;
    }
    if (seen.has(model.modelId)) {
      return `${label}（${providerId}）：模型 ID 重复：${model.modelId}`;
    }
    seen.add(model.modelId);
    models.push(model);
  }
  return { providerId, baseUrl, apiKey, models };
}

/** Validates untrusted renderer input; returns an error message when it is unusable. */
export function parseSetupInput(raw: unknown): SetupInput | string {
  const o = (raw ?? {}) as Record<string, unknown>;
  if (!Array.isArray(o.providers) || o.providers.length === 0) {
    return "至少需要配置一个 Provider";
  }
  if (o.providers.length > MAX_PROVIDERS) {
    return "Provider 数量过多";
  }
  const providers: ProviderInput[] = [];
  const ids = new Set<string>();
  for (const [i, rawProvider] of o.providers.entries()) {
    const provider = parseProvider(rawProvider, i);
    if (typeof provider === "string") {
      return provider;
    }
    if (ids.has(provider.providerId)) {
      return `Provider ID 重复：${provider.providerId}`;
    }
    ids.add(provider.providerId);
    providers.push(provider);
  }
  const pr = (o.primary ?? {}) as Record<string, unknown>;
  const pi = pr.provider;
  const mi = pr.model;
  if (
    typeof pi !== "number" ||
    typeof mi !== "number" ||
    !Number.isInteger(pi) ||
    !Number.isInteger(mi) ||
    !providers[pi]?.models[mi]
  ) {
    return "请选择一个主模型（primary）";
  }
  return { providers, primary: { provider: pi, model: mi } };
}

/** Fails when an entered Provider ID already exists in the current config. */
export function findExistingProviderConflict(
  configPath: string,
  input: SetupInput,
): string | undefined {
  if (!fs.existsSync(configPath)) {
    return undefined;
  }
  const existing = Object.keys(readConfig(configPath)?.models?.providers ?? {});
  const clash = input.providers.find((p) => existing.includes(p.providerId));
  return clash ? `Provider ID 已存在于现有配置中：${clash.providerId}，请换一个名称` : undefined;
}

/**
 * onboard rewrites gateway.* on an existing config: it regenerates the token and resets bind and
 * tailscale unless they are passed explicitly. Read them back so adding a provider does not
 * invalidate connected clients.
 */
function preservedGatewayArgs(configPath: string): string[] | string {
  if (!fs.existsSync(configPath)) {
    return [];
  }
  const gw = readConfig(configPath)?.gateway;
  if (!gw) {
    return [];
  }
  if (gw.mode === "remote") {
    return "现有配置是 remote 网关模式，暂不支持自动追加，请手动配置";
  }
  if (gw.auth?.mode === "password") {
    return "现有配置使用密码认证，暂不支持自动追加，请手动配置";
  }
  const args: string[] = [];
  if (gw.auth?.token !== undefined) {
    if (typeof gw.auth.token !== "string") {
      return "现有网关令牌使用了 SecretRef，暂不支持自动追加，请手动配置";
    }
    args.push("--gateway-token", gw.auth.token);
  }
  if (typeof gw.port === "number") {
    args.push("--gateway-port", String(gw.port));
  }
  if (typeof gw.bind === "string" && BINDS.has(gw.bind)) {
    args.push("--gateway-bind", gw.bind);
  }
  if (typeof gw.tailscale?.mode === "string" && TAILSCALE_MODES.has(gw.tailscale.mode)) {
    args.push("--tailscale", gw.tailscale.mode);
    if (gw.tailscale.resetOnExit === true) {
      args.push("--tailscale-reset-on-exit");
    }
  }
  return args;
}

function runOnboardProcess(
  provider: ProviderInput,
  model: ModelInput,
  preserved: string[],
): Promise<SetupResult> {
  const { node, entry, cwd } = resolveLaunch();
  const args = [
    entry,
    "onboard",
    "--non-interactive",
    "--accept-risk",
    "--mode",
    "local",
    "--flow",
    "quickstart",
    "--auth-choice",
    "custom-api-key",
    "--custom-base-url",
    provider.baseUrl,
    "--custom-model-id",
    model.modelId,
    "--custom-provider-id",
    provider.providerId,
    "--custom-compatibility",
    "openai",
    // The desktop app hosts the gateway itself, so no service/scheduled task and no health wait.
    "--no-install-daemon",
    "--skip-channels",
    "--skip-skills",
    "--skip-search",
    "--skip-health",
    "--skip-ui",
    ...preserved,
  ];

  // The key goes through the environment (onboard reads CUSTOM_API_KEY) so it never appears in a command line.
  const env = { ...process.env };
  if (provider.apiKey) {
    env.CUSTOM_API_KEY = provider.apiKey;
  } else {
    delete env.CUSTOM_API_KEY;
  }

  log(`onboard start (provider=${provider.providerId}, baseUrl=${provider.baseUrl}, model=${model.modelId})`);
  return new Promise((resolve) => {
    const child = spawn(node, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const collect = (d: Buffer) => {
      tail = (tail + d.toString()).slice(-4000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    const timer = setTimeout(() => child.kill(), ONBOARD_TIMEOUT_MS);
    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: `无法启动配置程序：${err.message}` });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      log(`onboard exited with code ${code}`);
      if (code === 0) {
        resolve({ ok: true });
        return;
      }
      const redacted = provider.apiKey ? tail.split(provider.apiKey).join("***") : tail;
      log(`onboard output tail: ${redacted}`);
      resolve({ ok: false, error: `配置失败（退出码 ${code}）：\n${redacted.trim()}` });
    });
  });
}

/** Same defaults onboard writes for a non-Azure custom model (src/commands/onboard-custom.ts). */
function buildModelEntry(model: ModelInput) {
  return {
    id: model.modelId,
    name: `${model.modelId} (Custom Provider)`,
    contextWindow: model.contextWindow,
    maxTokens: 4096,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
  };
}

/**
 * Applies what onboard cannot express: the context window of the primary model and the remaining
 * providers and models. Runs after onboard so the config already carries its metadata.
 */
function mergeRemaining(configPath: string, input: SetupInput, ensureAgents: boolean): SetupResult {
  const cfg = readConfig(configPath);
  if (!cfg) {
    return { ok: false, error: "配置程序已结束，但无法读取生成的配置文件" };
  }
  cfg.models ??= {};
  cfg.models.providers ??= {};
  const providers = cfg.models.providers as Record<string, any>;
  const { primary } = input;

  input.providers.forEach((p, pi) => {
    const entry = (providers[p.providerId] ??= {
      baseUrl: p.baseUrl,
      api: "openai-completions",
      ...(p.apiKey ? { apiKey: p.apiKey } : {}),
      models: [],
    });
    entry.models = Array.isArray(entry.models) ? entry.models : [];
    p.models.forEach((m, mi) => {
      const existing = entry.models.find((x: any) => x?.id === m.modelId);
      const isPrimary = pi === primary.provider && mi === primary.model;
      if (existing) {
        // onboard wrote the primary entry with the floor value; set what the user entered.
        existing.contextWindow = m.contextWindow;
      } else {
        entry.models.push(buildModelEntry(m));
      }
      // Keep every configured model selectable; the primary one is already registered by onboard.
      if (!isPrimary) {
        cfg.agents ??= {};
        cfg.agents.defaults ??= {};
        cfg.agents.defaults.models ??= {};
        cfg.agents.defaults.models[`${p.providerId}/${m.modelId}`] ??= {};
      }
    });
  });

  // Only for the first-time setup; adding a provider later must not touch agents.list.
  // Not fatal: without these agents only dragon-task-orchestrator is affected, and it is off by default.
  if (ensureAgents) {
    try {
      const added = ensureRequiredAgents(cfg);
      if (added.length > 0) {
        log(`agents added to agents.list: ${added.join(", ")}`);
      }
    } catch (err) {
      log(`agents: could not add required agents: ${String(err)}`);
    }
  }

  try {
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  } catch (err) {
    return { ok: false, error: `写入配置文件失败：${String(err)}` };
  }
  return { ok: true };
}

export async function runSetup(
  input: SetupInput,
  configPath: string,
  opts: { ensureAgents: boolean } = { ensureAgents: true },
): Promise<SetupResult> {
  const conflict = findExistingProviderConflict(configPath, input);
  if (conflict) {
    return { ok: false, error: conflict };
  }
  const preserved = preservedGatewayArgs(configPath);
  if (typeof preserved === "string") {
    return { ok: false, error: preserved };
  }

  const primaryProvider = input.providers[input.primary.provider];
  const primaryModel = primaryProvider.models[input.primary.model];
  const onboarded = await runOnboardProcess(primaryProvider, primaryModel, preserved);
  if (!onboarded.ok) {
    return onboarded;
  }
  const merged = mergeRemaining(configPath, input, opts.ensureAgents);
  if (merged.ok) {
    log(`setup complete: ${input.providers.length} provider(s), primary=${primaryProvider.providerId}/${primaryModel.modelId}`);
  }
  return merged;
}
