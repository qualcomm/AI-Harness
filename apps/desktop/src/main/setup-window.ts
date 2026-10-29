import path from "node:path";
import { type BrowserWindow, app, ipcMain, shell } from "electron";
import { type ConfigStatus, checkConfig, resolveConfigPath } from "./config";
import { detectGenieX, installGenieX } from "./geniex";
import { log } from "./log";
import { parseSetupInput, runSetup } from "./onboarding";

// dist/main -> ../../assets
const SETUP_HTML = path.join(__dirname, "..", "..", "assets", "setup.html");
export const LOADING_HTML = path.join(__dirname, "..", "..", "assets", "loading.html");

/**
 * first-run: the config is missing or has no provider, the gateway is not running, and the window
 *            is the only thing the app has to show.
 * add:       the user opened the form from the menu on a working setup to add providers.
 */
type Mode = "first-run" | "add";

interface Session {
  mode: Mode;
  /** Called after a successful first-run setup so the gateway can start. */
  onReady: () => void;
  /** Called to bring the main window back to where it was; used by "add" mode. */
  onFinish: () => void;
}

let registered = false;
let session: Session | null = null;

function registerIpc(): void {
  if (registered) {
    return;
  }
  registered = true;
  // Only calls coming from the setup page itself are served; the gateway's Control UI shares this window.
  const fromSetup = (e: Electron.IpcMainInvokeEvent) =>
    e.senderFrame?.url.startsWith("file:") === true && e.senderFrame.url.endsWith("setup.html");

  ipcMain.handle("setup:info", (e) => {
    if (!fromSetup(e) || !session) {
      return null;
    }
    // Read fresh each time: this handler outlives the first call and the config may have changed since.
    const status = checkConfig();
    return {
      mode: session.mode,
      configPath: status.path,
      problem: status.problem,
      hasExistingConfig: session.mode === "add" || status.problem === "no-provider",
      geniex: detectGenieX(),
    };
  });

  // Installing GenieX is offered, never forced: the user confirms in the form, and it does not block setup.
  ipcMain.handle("setup:install-geniex", async (e) => {
    if (!fromSetup(e)) {
      return { ok: false, error: "forbidden" };
    }
    return installGenieX();
  });

  ipcMain.handle("setup:submit", async (e, raw: unknown) => {
    if (!fromSetup(e) || !session) {
      return { ok: false, error: "forbidden" };
    }
    const input = parseSetupInput(raw);
    if (typeof input === "string") {
      return { ok: false, error: input };
    }
    const configPath = resolveConfigPath();
    const current = session;
    // The required internal agents belong to the first-time setup; adding a provider later leaves agents.list alone.
    const result = await runSetup(input, configPath, { ensureAgents: current.mode === "first-run" });
    if (!result.ok) {
      return result;
    }
    // Trust the file, not the exit code: the gateway must find a provider after onboard.
    const after = checkConfig(configPath);
    if (!after.ok) {
      log(`config still incomplete after onboard: ${after.problem}`);
      return { ok: false, error: "配置程序已结束，但配置文件中仍没有 Provider，请查看日志后重试" };
    }
    log(`config check passed after onboard (${current.mode})`);
    if (current.mode === "first-run") {
      current.onReady();
    } else {
      current.onFinish();
    }
    return { ok: true, mode: current.mode };
  });

  ipcMain.handle("setup:open-config", (e) => {
    if (fromSetup(e)) {
      void shell.showItemInFolder(resolveConfigPath());
    }
  });

  // "add" mode leaves the form without quitting the app; first-run has nothing else to show, so it quits.
  ipcMain.handle("setup:quit", (e) => {
    if (!fromSetup(e) || !session) {
      return;
    }
    if (session.mode === "add") {
      session.onFinish();
    } else {
      app.quit();
    }
  });
}

/**
 * Shows the setup form in the main window. `onReady` is called once the first-run config passes
 * the check; the form then keeps its own loading state until the caller navigates the window to
 * the gateway.
 */
export function showSetup(win: BrowserWindow, onReady: () => void): void {
  registerIpc();
  session = { mode: "first-run", onReady, onFinish: () => undefined };
  void win.loadFile(SETUP_HTML);
}

/** Opens the same form on an existing setup to add providers; `onFinish` restores the previous page. */
export function showAddProvider(win: BrowserWindow, onFinish: () => void): void {
  registerIpc();
  session = { mode: "add", onReady: () => undefined, onFinish };
  void win.loadFile(SETUP_HTML);
}

export type { ConfigStatus };
