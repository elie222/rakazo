// Only this disposable process loads the interpreter and its WASM dependency.

import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { InlineCodemodeSandbox } from "@earendil-works/pi-codemode/portable";

const lines = createInterface({ input: stdin })[Symbol.asyncIterator]();
async function receive() {
  const { value } = await lines.next();
  return JSON.parse(value);
}
function send(message) {
  stdout.write(`${JSON.stringify(message)}\n`);
}
const { code } = await receive();
const wasm = await WebAssembly.compile(
  await Deno.readFile(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))),
);
let busy = false;
let quiet = false;
const sandbox = new InlineCodemodeSandbox({
  wasm,
  memoryLimitBytes: 16 * 1024 * 1024,
  timeoutMs: 60000,
  tools: [
    {
      name: "finishQuietly",
      async execute() {
        if (busy) throw new Error("Await each call before finishing.");
        quiet = true;
        return null;
      },
    },
    {
      name: "call",
      async execute(args) {
        if (busy) throw new Error("Await each call before starting the next.");
        quiet = false;
        busy = true;
        try {
          send({ call: args });
          return await receive();
        } finally {
          busy = false;
        }
      },
    },
  ],
});
const result = await sandbox.execute(code);
send(result.ok ? { value: result.value ?? null, quiet } : { error: result.error.message });
