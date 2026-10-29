import path from "node:path";
import { Menu, Tray, nativeImage } from "electron";
import type { GatewayManager } from "./gateway";

// dist/main -> ../../assets; electron-builder packs app files into the asar, so this resolves in both modes.
export const ICON_PATH = path.join(__dirname, "..", "..", "assets", "icon.ico");

export interface TrayActions {
  showWindow: () => void;
  openLogs: () => void;
  quit: () => void;
}

const STATE_LABEL: Record<string, string> = {
  stopped: "已停止",
  starting: "启动中…",
  ready: "运行中",
  crashed: "异常退出",
};

export function createTray(gateway: GatewayManager, actions: TrayActions): Tray {
  const tray = new Tray(nativeImage.createFromPath(ICON_PATH));
  tray.setToolTip("AI-Harness");

  const refresh = (): void => {
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `网关：${STATE_LABEL[gateway.state]}`, enabled: false },
        { label: "打开控制台", click: actions.showWindow },
        { type: "separator" },
        { label: "启动网关", enabled: gateway.state === "stopped" || gateway.state === "crashed", click: () => void gateway.start() },
        { label: "停止网关", enabled: gateway.state === "ready" || gateway.state === "starting", click: () => void gateway.stop() },
        { label: "打开日志目录", click: actions.openLogs },
        { type: "separator" },
        { label: "退出", click: actions.quit },
      ]),
    );
  };

  gateway.on("state", refresh);
  tray.on("click", actions.showWindow);
  refresh();
  return tray;
}
