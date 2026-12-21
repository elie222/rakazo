/** Paid, opt-in check. Only uses disposable guests and synthetic dependencies. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { DevSandboxRef } from "@rakazo/adapter-kit";
import { createBoatClient } from "./boat-client.js";
import { BoatApiError } from "./boat-errors.js";
import { BoatSandboxProvider } from "./boat-sandbox.js";

const apiKey = process.env.BOAT_API_KEY?.trim();
if (!apiKey) throw new Error("Set BOAT_API_KEY for a disposable test account");
const client = createBoatClient({ apiKey });
const provider = new BoatSandboxProvider({ apiKey }, client);
const templateRef = `rz-tpl-${randomBytes(8).toString("hex")}`;
const signal = AbortSignal.timeout(6 * 60_000);
const ttlSeconds = 300;
const dependency = `$HOME/.local/lib/${templateRef}`;
let attempted = false;

async function checkGuest(botId: string, from?: string) {
  const context = {
    botId,
    operationId: botId,
    spaceId: botId,
    userId: botId,
    traceId: botId,
    signal,
  };
  const start = performance.now();
  const ref: DevSandboxRef = {
    id: botId,
    ...(await provider.createDevSandbox(
      {
        botId,
        userId: botId,
        size: "small",
        connectionUserId: null,
        ttlSeconds,
        templateRef: from,
      },
      context,
    )),
  };
  try {
    const setup = from
      ? ""
      : `mkdir -p "${dependency}"
printf '%s\\n' 'def answer(): return 42' > "${dependency}/sample_dependency.py"`;
    const command = `set -eu
${setup}
test "$RAKAZO_BOT_ID" = "${botId}"
PYTHONPATH="${dependency}" python3 -c 'import sample_dependency as dep; assert dep.answer() == 42'`;
    const sandboxId = ref.providerRef;
    const remaining = async () => {
      const { sandbox } = await client.get({ sandboxId }, { signal });
      return ((sandbox.archiveAfter?.getTime() ?? 0) - Date.now()) / 1000;
    };
    if (from) {
      await client.update({ sandboxId, updateSandboxRequest: { ttlSeconds: 60 } }, { signal });
      const before = await remaining();
      assert.ok(before > 0 && before <= 90);
    }
    async function execute(script: string) {
      let exit: number | undefined;
      for await (const event of provider.execDevSandbox(
        ref,
        { command: script, ttlSeconds, timeoutMs: 30000 },
        context,
      )) {
        if (event.type === "exit") exit = event.code;
      }
      if (exit !== 0) throw new Error(`Dependency or identity check failed (exit ${exit})`);
    }
    const marker = `"${dependency}/consumer"`;
    await execute(from ? `${command}\nprintf '%s' "${botId}" > ${marker}` : command);
    if (from) {
      const after = await remaining();
      process.stdout.write(`Deadline seconds 60 to ${Math.round(after)}\n`);
      assert.ok(after > ttlSeconds - 60 && after <= ttlSeconds + 30);
    }
    process.stdout.write(`${botId} verified in ${Math.round(performance.now() - start)} ms\n`);
    if (!from) {
      attempted = true;
      await provider.saveDevTemplate(ref, templateRef, context);
      process.stdout.write("Snapshot ready\n");
    } else {
      const computer = { id: ref.id, botId, kind: ref.kind, providerRef: sandboxId };
      await provider.stop(computer, context);
      assert.ok(await provider.isStopped(computer, context));
      const resume = performance.now();
      // Only this guest has the marker. A new copy of the template must fail.
      await execute(`${command}\ntest "$(cat ${marker})" = "${botId}"`);
      const seconds = await remaining();
      assert.ok(seconds > ttlSeconds - 60 && seconds <= ttlSeconds + 30);
      process.stdout.write(
        `Resume verified in ${Math.round(performance.now() - resume)} ms, deadline ${Math.round(seconds)} s\n`,
      );
    }
  } finally {
    await provider.deleteDevSandbox(ref, AbortSignal.timeout(90_000));
    process.stdout.write("Guest removed\n");
  }
}

try {
  await checkGuest("template-source");
  await checkGuest("template-consumer", templateRef);
} finally {
  if (attempted) {
    const cleanup = AbortSignal.timeout(60_000);
    await provider.deleteDevTemplate(
      { kind: "boat", ownConnection: false, connectionUserId: null, templateRef },
      cleanup,
    );
    await assert.rejects(
      client.getSavedSnapshot({ name: templateRef }, { signal: cleanup }),
      (error) => error instanceof BoatApiError && error.response.status === 404,
      "Template deletion could not be confirmed",
    );
    process.stdout.write("Template removal verified\n");
  }
}
