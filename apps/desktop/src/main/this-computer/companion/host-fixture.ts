// This verification companion exercises the production framing and cancellation
// without opening a port, accessing credentials or reading the app data directory.
import { serveHost } from "./protocol.js";

void serveHost(
  process.stdin,
  (line) => process.stdout.write(line),
  async () => ({
    async start() {
      return "http://127.0.0.1:45173";
    },
    async registration(account) {
      return account ? "registered" : "open";
    },
    async stop() {},
  }),
);
