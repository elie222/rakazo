import { expect, it } from "vitest";
import { CursorCloudAgentEmulator, EmulatorCloudAgentProvider } from "./cloud-agent-emulator.js";

it("keeps each completed run's pull request when a follow-up finishes", async () => {
  const provider = new EmulatorCloudAgentProvider(new CursorCloudAgentEmulator());
  const context = {
    operationId: "operation",
    traceId: "trace",
    spaceId: "space",
    userId: "user",
    signal: new AbortController().signal,
  };
  const first = await provider.launch(
    { idempotencyKey: "create", prompt: "Add docs", repository: "https://example.test/demo" },
    context,
  );
  const original = "https://example.test/demo/pull/1";
  provider.emulator.complete(first.id, { prUrl: original });
  const next = await provider.reply(first.id, { prompt: "Add tests" }, context);
  const followup = "https://example.test/demo/pull/2";
  provider.emulator.complete(first.id, { prUrl: followup });
  expect((await provider.get(first.id, context, next.latestRunId)).prUrl).toBe(followup);
  expect((await provider.get(first.id, context, first.latestRunId)).prUrl).toBe(original);
});
