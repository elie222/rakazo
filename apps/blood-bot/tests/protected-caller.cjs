// Even the bundled Node runtime must be refused when Blood did not launch it.
// Keep stdin open. A dialog that starts reading a request will time out.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

const dialog = spawn(process.argv[2], [], { env: {}, timeout: 5000 });
let output = "";
dialog.stdout.on("data", (chunk) => {
  output += chunk;
});
dialog.on("close", (code) => {
  assert.equal(code, 1);
  assert.equal(output, "");
});
