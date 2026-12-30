import { privatePipe } from "@rakazo/core/node/node-process";
import { createHost } from "./controller.js";
import { serveHost } from "./protocol.js";

async function main() {
  if (
    process.argv.length !== 2 ||
    !privatePipe(0, process.stdin) ||
    !privatePipe(1, process.stdout)
  ) {
    process.exitCode = 1;
    return;
  }
  const close = () => process.stdin.destroy();
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
  process.stdout.on("error", close);
  await serveHost(
    process.stdin,
    (line) => {
      if (!process.stdout.write(line)) close();
    },
    () => createHost(__dirname),
  );
}

void main().catch(() => {
  process.exitCode = 1;
});
