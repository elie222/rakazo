/** Paid, opt-in check. Never takes an existing guest ID. */
import assert from "node:assert/strict";
import { createBoatClient } from "./boat-client.js";
import { BOAT_TTL_SECONDS } from "./boat-lifecycle.js";
import { BoatSandboxProvider } from "./boat-sandbox.js";

const apiKey = process.env.BOAT_API_KEY?.trim();
if (!apiKey) throw new Error("Set BOAT_API_KEY for a disposable test account");
const client = createBoatClient({ apiKey });
const provider = new BoatSandboxProvider({ apiKey }, client);
const botId = "renewal-test";
const signal = AbortSignal.timeout(5 * 60_000);
const context = {
  botId,
  operationId: botId,
  userId: botId,
  spaceId: botId,
  traceId: botId,
  signal,
};
const guest = await provider.provision({ botId, homePath: "/unused" }, context);
try {
  await provider.prepare(guest, context);
  const sandboxId = guest.providerRef;
  const deadline = async () => {
    const { sandbox } = await client.get({ sandboxId }, { signal });
    assert.ok(sandbox.archiveAfter);
    return sandbox.archiveAfter.getTime();
  };
  await client.update({ sandboxId, updateSandboxRequest: { ttlSeconds: 60 } }, { signal });
  const original = await deadline();
  assert.ok(original > Date.now() && original < Date.now() + 90_000);
  assert.ok(await provider.isRunning(guest, context));
  assert.equal(await deadline(), original);
  process.stdout.write("Verified passive check left the short deadline unchanged\n");
  assert.ok(await provider.isRunning(guest, { ...context, forExecution: true }));
  const renewed = await deadline();
  assert.ok(renewed >= Date.now() + (BOAT_TTL_SECONDS - 30) * 1000);
  process.stdout.write("Verified execution renewed the two-hour deadline\n");

  // One uninterrupted process must outlive the original deadline. A fresh
  // command after expiry could silently resume the guest and hide the bug.
  const seconds = Math.ceil((original - Date.now()) / 1000) + 10;
  assert.ok(seconds > 10 && seconds <= 100);
  let exit: number | undefined;
  for await (const event of provider.execute(
    guest,
    { argv: ["sleep", String(seconds)], timeoutMs: 120_000 },
    context,
  )) {
    if (event.type === "exit") exit = event.code;
  }
  assert.equal(exit, 0);
  assert.ok(Date.now() > original);
  assert.ok(await provider.isRunning(guest, context));
  process.stdout.write("Verified running command survived the original deadline\n");
} finally {
  await provider.destroy(
    guest,
    { ...context, signal: AbortSignal.timeout(90000) },
    { requireRemoval: true },
  );
  process.stdout.write("Removed disposable guest\n");
}
