import path from "node:path";
import { BrowserWindow, ipcMain } from "electron";
import { parseAgentSettingsInput, readAgentSettings, saveAgentSettings } from "./agent-settings";
import { resolveConfigPath } from "./config";
import { ICON_PATH } from "./tray";

// dist/main -> ../../assets
const PAGE = path.join(__dirname, "..", "..", "assets", "agents.html");
const PRELOAD = path.join(__dirname, "..", "preload", "agents.js");

let registered = false;
let win: BrowserWindow | null = null;

function registerIpc(): void {
  if (registered) {
    return;
  }
  registered = true;
  // Only this page may use these channels; the gateway's Control UI never gets this preload.
  const fromPage = (e: Electron.IpcMainInvokeEvent) =>
    e.senderFrame?.url.startsWith("file:") === true && e.senderFrame.url.endsWith("agents.html");

  ipcMain.handle("agents:load", (e) => {
    if (!fromPage(e)) {
      return null;
    }
    const state = readAgentSettings(resolveConfigPath());
    return typeof state === "string" ? { error: state } : { state };
  });

  ipcMain.handle("agents:save", (e, raw: unknown) => {
    if (!fromPage(e)) {
      return { ok: false, error: "forbidden" };
    }
    const parsed = parseAgentSettingsInput(raw);
    if (!parsed.ok) {
      return parsed;
    }
    return saveAgentSettings(resolveConfigPath(), parsed.value);
  });

  ipcMain.handle("agents:close", (e) => {
    if (fromPage(e)) {
      win?.close();
    }
  });
}

/** Opens (or focuses) the agent settings window. */
export function showAgentSettings(): void {
  registerIpc();
  if (win && !win.isDestroyed()) {
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 980,
    height: 780,
    title: "Agent Settings",
    icon: ICON_PATH,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: PRELOAD },
  });
  win.on("closed", () => {
    win = null;
  });
  void win.loadFile(PAGE);
}
