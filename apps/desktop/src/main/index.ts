import path from "node:path";
import { BrowserWindow, app, shell } from "electron";
import { checkConfig } from "./config";
import { GatewayManager } from "./gateway";
import { confirmAndRestart, registerGatewayControl } from "./gateway-control";
import { log } from "./log";
import { createMenu } from "./menu";
import { LOADING_HTML, showAddProvider, showSetup } from "./setup-window";
import { ICON_PATH, createTray } from "./tray";

const gateway = new GatewayManager();
let win: BrowserWindow | null = null;
let quitting = false;

// dist/main -> ../preload
const PRELOAD = path.join(__dirname, "..", "preload", "index.js");

function unreadableHtml(configPath: string): string {
  const escaped = configPath.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(
      '<body style="font-family:\'Segoe UI\',sans-serif;background:#fff;color:#1f2328;padding:40px">' +
        "<h2>The configuration file cannot be read</h2>" +
        `<p><code>${escaped}</code> is not valid JSON.</p>` +
        "<p>Fix the file by hand, or rename it and restart the app to configure again.</p></body>",
    )
  );
}

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    show: false,
    icon: ICON_PATH,
    // The preload only exposes window.harness on local file: pages (the setup form), never on the gateway UI.
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: PRELOAD },
  });
  w.once("ready-to-show", () => w.show());
  // Closing the window hides to tray; the tray "退出" action really quits.
  // Until the config is complete no gateway is running, so there is nothing to keep in the tray.
  w.on("close", (e) => {
    if (quitting) {
      return;
    }
    if (!checkConfig().ok) {
      app.quit();
      return;
    }
    e.preventDefault();
    w.hide();
  });
  // External links open in the system browser, never inside the app window.
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  void w.loadFile(LOADING_HTML);
  return w;
}

/**
 * Opens the provider form over the main window on a working setup. The page that was showing is
 * restored afterwards: the gateway UI when it is up, otherwise the loading page.
 */
function openAddProvider(): void {
  if (!win) {
    return;
  }
  const status = checkConfig();
  if (!status.ok) {
    // First-run setup is already on screen (or the file is unreadable); there is nothing to add to yet.
    win.show();
    return;
  }
  const restore = () => {
    if (gateway.state === "ready") {
      win?.loadURL(gateway.url).catch((err) => log(`loadURL failed: ${String(err)}`));
    } else {
      void win?.loadFile(LOADING_HTML);
    }
  };
  win.show();
  showAddProvider(win, restore);
}

function showWindow(): void {
  if (!win) {
    return;
  }
  win.show();
  win.focus();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showWindow);

  void app.whenReady().then(() => {
    registerGatewayControl(gateway);
    createMenu({
      gateway,
      addProvider: openAddProvider,
      restartGateway: () => confirmAndRestart(gateway, "menu"),
    });
    win = createWindow();
    createTray(gateway, {
      showWindow,
      openLogs: () => void shell.openPath(gateway.logDir),
      quit: () => app.quit(),
    });

    gateway.on("state", (s) => {
      log(`gateway state -> ${s} (${gateway.url})`);
      if (s === "ready") {
        win?.loadURL(gateway.url).catch((err) => log(`loadURL failed: ${String(err)}`));
      } else if (s === "crashed") {
        void win?.loadFile(LOADING_HTML);
      } else if (s === "starting" && win && !win.webContents.getURL().startsWith("file:")) {
        // A restart: the gateway page is about to go away, so show progress rather than a dead page.
        void win.loadFile(LOADING_HTML);
      }
    });
    const status = checkConfig();
    if (status.ok) {
      void gateway.start();
    } else if (status.problem === "unreadable") {
      // onboard refuses an invalid config file, so repair is left to the user.
      log(`config unreadable: ${status.path}`);
      void win.loadURL(unreadableHtml(status.path));
    } else {
      log(`config incomplete (${status.problem}): ${status.path}; showing setup`);
      showSetup(win, () => void gateway.start());
    }
  });

  app.on("before-quit", (e) => {
    if (quitting) {
      return;
    }
    quitting = true;
    log("before-quit: stopping gateway");
    e.preventDefault();
    void gateway.stop().finally(() => app.quit());
  });
}
