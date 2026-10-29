import fs from "node:fs";
import path from "node:path";
import { Menu, app, dialog, shell } from "electron";
import { showAgentSettings } from "./agent-settings-window";
import { resolveConfigPath } from "./config";
import type { GatewayManager } from "./gateway";
import { resolveLaunch } from "./gateway";
import { showLocalModelSettings } from "./local-model-window";
import { log } from "./log";
import { showOrchestratorSettings } from "./orchestrator-window";

export interface MenuActions {
  gateway: GatewayManager;
  addProvider: () => void;
  restartGateway: () => Promise<{ ok: boolean; cancelled?: boolean; error?: string }>;
}

async function openConfigFile(): Promise<void> {
  const configPath = resolveConfigPath();
  if (fs.existsSync(configPath)) {
    // shell.openPath resolves to an error message instead of throwing.
    const error = await shell.openPath(configPath);
    if (error) {
      log(`open config failed: ${error} (${configPath})`);
      await dialog.showMessageBox({ type: "error", message: "Could not open the configuration file", detail: `${configPath}\n${error}` });
    }
    return;
  }
  const dir = path.dirname(configPath);
  if (fs.existsSync(dir)) {
    shell.showItemInFolder(dir);
    return;
  }
  await dialog.showMessageBox({ type: "info", message: "The configuration file has not been created yet", detail: configPath });
}

async function openConfigFolder(): Promise<void> {
  const configPath = resolveConfigPath();
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) {
    await dialog.showMessageBox({ type: "info", message: "The configuration folder has not been created yet", detail: dir });
    return;
  }
  const error = await shell.openPath(dir);
  if (error) {
    log(`open config folder failed: ${error} (${dir})`);
    await dialog.showMessageBox({ type: "error", message: "Could not open the configuration folder", detail: `${dir}\n${error}` });
  }
}

function formatUptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

const STATE_TEXT: Record<string, string> = {
  stopped: "Stopped",
  starting: "Starting…",
  ready: "Running",
  crashed: "Exited unexpectedly",
};

async function showGatewayStatus(gateway: GatewayManager): Promise<void> {
  const s = gateway.snapshot;
  const lines = [`Status: ${STATE_TEXT[s.state] ?? s.state}`, `Address: ${gateway.url}`];
  if (s.state === "ready" || s.state === "starting") {
    lines.push(
      s.owned
        ? `Process: started by this app (PID ${s.pid ?? "unknown"})`
        : "Process: already running when this app started (not managed by this app)",
    );
  }
  if (s.owned && s.startedAt !== null && s.state === "ready") {
    lines.push(`Up for: ${formatUptime(Date.now() - s.startedAt)}`);
  }
  lines.push(`Configuration: ${resolveConfigPath()}`, `Logs: ${gateway.logDir}`);
  await dialog.showMessageBox({ type: "info", message: "Gateway status", detail: lines.join("\n") });
}

async function showAbout(): Promise<void> {
  let harnessVersion = "unknown";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(resolveLaunch().cwd, "package.json"), "utf8"));
    if (typeof pkg.version === "string") {
      harnessVersion = pkg.version;
    }
  } catch (err) {
    log(`about: could not read harness version: ${String(err)}`);
  }
  await dialog.showMessageBox({
    type: "info",
    message: "AI-Harness",
    detail: [
      `Desktop app: ${app.getVersion()}`,
      `Gateway (openclaw): ${harnessVersion}`,
      `Electron: ${process.versions.electron}`,
      `Chromium: ${process.versions.chrome}`,
      `Node (app): ${process.versions.node}`,
      `Architecture: ${process.arch}`,
    ].join("\n"),
  });
}

/** Replaces Electron's default menu, which would otherwise expose reload and developer tools. */
export function createMenu(actions: MenuActions): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "File",
        submenu: [{ label: "Exit", click: () => app.quit() }],
      },
      {
        label: "Config",
        submenu: [
          { label: "Open Config File", click: () => void openConfigFile() },
          { type: "separator" },
          { label: "Add Provider…", click: actions.addProvider },
          { label: "Agent Settings…", click: () => showAgentSettings() },
          { label: "Orchestrator Settings…", click: () => showOrchestratorSettings() },
          { label: "Local Model Settings…", click: () => showLocalModelSettings() },
        ],
      },
      {
        label: "Gateway",
        submenu: [
          {
            label: "Restart Gateway",
            click: () => {
              void actions.restartGateway().then(async (res) => {
                // A cancelled confirmation is not a failure; anything else the user needs to hear about.
                if (!res.ok && !res.cancelled) {
                  await dialog.showMessageBox({ type: "warning", message: "Could not restart the gateway", detail: res.error ?? "" });
                }
              });
            },
          },
          { type: "separator" },
          { label: "Gateway Status…", click: () => void showGatewayStatus(actions.gateway) },
        ],
      },
      {
        label: "Help",
        submenu: [
          { label: "Open Logs Folder", click: () => void shell.openPath(actions.gateway.logDir) },
          { label: "Open Config Folder", click: () => void openConfigFolder() },
          { type: "separator" },
          { label: "About AI-Harness", click: () => void showAbout() },
        ],
      },
    ]),
  );
}
