import path from "node:path";
import { privatePipe } from "@rakazo/core/node/node-process";
import { nativeMenuChat } from "./native.js";
import { startMiniChat } from "./panel.js";

if (process.argv.length !== 2 || !privatePipe(0, process.stdin) || !privatePipe(1, process.stdout))
  process.exit(1);
const binary = path.join(__dirname, "..", "MacOS", "rakazo-menu-chat");
const chat = nativeMenuChat(
  startMiniChat.bind(null, binary),
  (event) => {
    if (!process.stdout.write(`${JSON.stringify(event)}\n`) || event.type === "failed") shutdown();
  },
  fetch,
);
function shutdown() {
  chat.close();
  process.stdin.destroy();
  process.stdout.end(() => process.exit(0));
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => chat.push(chunk));
process.stdin.on("end", shutdown);
process.stdin.on("error", shutdown);
process.stdout.on("error", () => {
  chat.close();
  process.exit(1);
});
