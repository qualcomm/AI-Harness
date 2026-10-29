import path from "node:path";
import { BrowserWindow, ipcMain } from "electron";
import { resolveConfigPath } from "./config";
import { parseLocalModelInput, readLocalModelState, saveLocalModelSettings } from "./local-model";
import { ICON_PATH } from "./tray";

// dist/main -> ../../assets
const PAGE = path.join(__dirname, "..", "..", "assets", "local-model.html");
const PRELOAD = path.join(__dirname, "..", "preload", "local-model.js");

let registered = false;
let win: BrowserWindow | null = null;

function registerIpc(): void {
  if (registered) {
    return;
  }
  registered = true;
  // Only this page may use these channels; the gateway's Control UI never gets this preload.
  const fromPage = (e: Electron.IpcMainInvokeEvent) =>
    e.senderFrame?.url.startsWith("file:") === true && e.senderFrame.url.endsWith("local-model.html");

  ipcMain.handle("localmodel:load", (e) => {
    if (!fromPage(e)) {
      return null;
    }
    const state = readLocalModelState(resolveConfigPath());
    return typeof state === "string" ? { error: state } : { state };
  });

  ipcMain.handle("localmodel:save", (e, raw: unknown) => {
    if (!fromPage(e)) {
      return { ok: false, error: "forbidden" };
    }
    const parsed = parseLocalModelInput(raw);
    if (!parsed.ok) {
      return parsed;
    }
    return saveLocalModelSettings(resolveConfigPath(), parsed.value);
  });

  ipcMain.handle("localmodel:close", (e) => {
    if (fromPage(e)) {
      win?.close();
    }
  });
}

/** Opens (or focuses) the local model settings window. */
export function showLocalModelSettings(): void {
  registerIpc();
  if (win && !win.isDestroyed()) {
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 860,
    height: 780,
    title: "Local Model Settings",
    icon: ICON_PATH,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: PRELOAD },
  });
  win.on("closed", () => {
    win = null;
  });
  void win.loadFile(PAGE);
}
