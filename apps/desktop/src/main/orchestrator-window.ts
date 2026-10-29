import path from "node:path";
import { BrowserWindow, ipcMain } from "electron";
import { resolveConfigPath } from "./config";
import {
  INT_FIELDS,
  parseOrchestratorInput,
  readOrchestratorState,
  saveOrchestratorSettings,
} from "./orchestrator";
import { ICON_PATH } from "./tray";

// dist/main -> ../../assets
const PAGE = path.join(__dirname, "..", "..", "assets", "orchestrator.html");
const PRELOAD = path.join(__dirname, "..", "preload", "orchestrator.js");

let registered = false;
let win: BrowserWindow | null = null;

function registerIpc(): void {
  if (registered) {
    return;
  }
  registered = true;
  // Only this page may use these channels; the gateway's Control UI never gets this preload.
  const fromPage = (e: Electron.IpcMainInvokeEvent) =>
    e.senderFrame?.url.startsWith("file:") === true && e.senderFrame.url.endsWith("orchestrator.html");

  ipcMain.handle("orchestrator:load", (e) => {
    if (!fromPage(e)) {
      return null;
    }
    const state = readOrchestratorState(resolveConfigPath());
    return typeof state === "string" ? { error: state } : { state, intFields: INT_FIELDS };
  });

  ipcMain.handle("orchestrator:save", (e, raw: unknown) => {
    if (!fromPage(e)) {
      return { ok: false, error: "forbidden" };
    }
    const parsed = parseOrchestratorInput(raw);
    if (!parsed.ok) {
      return parsed;
    }
    return saveOrchestratorSettings(resolveConfigPath(), parsed.value);
  });

  ipcMain.handle("orchestrator:close", (e) => {
    if (fromPage(e)) {
      win?.close();
    }
  });
}

/** Opens (or focuses) the orchestrator settings window. */
export function showOrchestratorSettings(): void {
  registerIpc();
  if (win && !win.isDestroyed()) {
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 820,
    height: 780,
    title: "Orchestrator Settings",
    icon: ICON_PATH,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: PRELOAD },
  });
  win.on("closed", () => {
    win = null;
  });
  void win.loadFile(PAGE);
}
