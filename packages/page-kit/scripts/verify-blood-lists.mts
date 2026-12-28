// Exercise the bundled adapter with the two boundaries it sees in WebKit.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { PAGE_COLLECTIONS_MAX } from "@rakazo/contracts";

let receive: (event: object) => void;
let answer: (ok: boolean) => void;
let writes = 0;
const frame = { postMessage: (reply: { ok: boolean }) => answer(reply.ok) };
const lists = {
  async postMessage(raw: string) {
    const { input } = JSON.parse(raw);
    if (input.change) {
      writes++;
      return JSON.stringify({ record: null });
    }
    if (input.sourceId.startsWith("missing")) throw new Error("Unavailable");
    return JSON.stringify({
      fields: [{ id: "title", name: "Title", type: "text" }],
      can: ["create"],
      records: [],
      name: "Tasks",
    });
  },
};
const window = {
  webkit: { messageHandlers: { lists } },
  addEventListener(kind: string, listener: typeof receive) {
    if (kind === "message") receive = listener;
  },
};
runInNewContext(JSON.parse(readFileSync(process.argv[2]!, "utf8")).lists, {
  window,
  document: { querySelector: () => ({ contentWindow: frame }) },
  navigator: { userActivation: { hasBeenActive: true } },
  TextEncoder,
  TextDecoder,
  URL,
  AbortController,
});
function request(source: string, operation: object = { read: {} }) {
  return new Promise<boolean>((resolve) => {
    answer = resolve;
    receive({
      origin: "null",
      source: frame,
      data: { type: "rakazo-page:list", id: "req", source, ...operation },
    });
  });
}
const create = { change: { kind: "create", clientNonce: "create-001", values: { title: "Walk" } } };
for (let i = 0; i <= PAGE_COLLECTIONS_MAX; i++) assert.equal(await request(`missing${i}`), false);
assert.equal(await request("missing0", create), false);
for (let i = 0; i < PAGE_COLLECTIONS_MAX; i++) assert.equal(await request(`list${i}`), true);
assert.equal(await request("extra"), false);
assert.equal(await request("extra", create), false);
assert.equal(await request("list0"), true);
assert.equal(await request("list0", create), true);
assert.equal(writes, 1);
