import { existsSync } from "node:fs";
import path from "node:path";
import { app } from "electron";

export { startMiniChat } from "./panel.js";

export function miniChatBinary() {
  if (
    process.platform !== "darwin" ||
    !(Number.parseInt(process.getSystemVersion?.() ?? "", 10) >= 26)
  )
    return;
  const dir = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), "build");
  const binary = path.join(dir, "mini-chat", "rakazo-mini-chat");
  return existsSync(binary) ? binary : undefined;
}
