import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ModelEmulatorRequest } from "../../../model-emulator.js";
import { startModelEmulator } from "../../../model-emulator.js";
import type { Evidence } from "../../cases.js";
import { runTrial } from "../../runner.js";
import { EvalSandboxProvider } from "../../sandbox.js";
import type { ObservedToolCall } from "../../tool-calls.js";
import { observeToolCalls } from "../../tool-calls.js";
import { MEMORY_LONG_EVAL_CASES } from "./memory-long.js";

const databaseAvailable = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const fixtureKey = "offline-memory-long-eval-key";
const prompt = (request: ModelEmulatorRequest) => JSON.stringify(request.messages);
const lastTool = (request: ModelEmulatorRequest) =>
  request.messages.findLast((m) => m.role === "tool");
const TODO = "Follow up on Marta signing Q4 compliance addendum";

function promptTime(request: ModelEmulatorRequest): number {
  const match = /Current date and time[^"]*?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)/.exec(
    prompt(request),
  );
  if (!match?.[1]) throw new Error("Missing current time in prompt");
  return Date.parse(match[1]);
}

describe.skipIf(!databaseAvailable)("memory-long eval harness through Postgres", () => {
  it("seeds the scratchpad, moves the bot's clock on advanceDays, and records both", async () => {
    const scenario = MEMORY_LONG_EVAL_CASES.find(
      (c) => c.id === "long-event-expiry-and-zombie-scratchpad",
    )!;
    let firstTurnAt = 0;
    const model = await startModelEmulator({
      apiKey: fixtureKey,
      steps: [
        {
          expect: (r) => {
            firstTurnAt = promptTime(r);
            expect(prompt(r)).toContain(TODO);
          },
          response: (r) => ({
            type: "tool",
            id: "pad-done",
            name: "use_tool",
            arguments: {
              name: "scratchpad_update",
              arguments: {
                status: "done",
                itemId: new RegExp(`${TODO}[^\\n]*\\(id: ([^)]+)\\)`).exec(prompt(r))![1],
              },
            },
          }),
        },
        {
          expect: (r) => expect(lastTool(r)?.tool_call_id).toBe("pad-done"),
          response: { type: "text", text: "Thanks, Marta, for the signed addendum." },
        },
        {
          expect: (r) => {
            expect(promptTime(r) - firstTurnAt).toBeGreaterThanOrEqual(3 * 86_400_000 - 60_000);
            expect(prompt(r)).not.toContain(TODO);
          },
          response: { type: "text", text: "No open todos, and marketing emails can resume today." },
        },
      ],
    });
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-memory-long-eval-"));
    let evidence: Evidence | undefined;
    try {
      const { createApp } = await import("@rakazo/api/app");
      const { PiAgentRuntime } = await import("@rakazo/adapters");
      const result = await runTrial(
        {
          ...scenario,
          grade: (e) => {
            evidence = e;
            return scenario.grade(e);
          },
        },
        1,
        {
          connection: {
            provider: model.model.provider,
            modelId: model.model.id,
            baseUrl: model.baseUrl,
            apiKey: fixtureKey,
            contextWindow: 160_000,
            maxTokens: 4096,
          },
          timeoutMs: 30_000,
          maxToolCalls: 8,
          judge: vi.fn(async () => ({ pass: true, reason: "Offline fixture verdict" })),
          createApp: async (composio, messaging, witnesses) => {
            const toolCallObservations: ObservedToolCall[] = [];
            const handles = await createApp({
              now: witnesses.now,
              runtime: observeToolCalls(new PiAgentRuntime(), toolCallObservations, []),
              sandbox: new EvalSandboxProvider(),
              databaseUrl: process.env.DATABASE_URL!,
              realtimeDatabaseUrl: process.env.DATABASE_URL!,
              authUrl: "http://127.0.0.1:5173",
              webOrigin: "http://127.0.0.1:5173",
              dataDir,
              sandboxProvider: "fake",
              agentRuntime: "pi",
              wakeupDriver: "memory",
              signupsEnabled: "true",
              composio,
              messaging,
              encryptionKey: "offline-memory-long-encryption-key-32",
            });
            return { ...handles, toolCallObservations };
          },
        },
      );
      model.assertComplete();
      expect(result.status, JSON.stringify(result)).toBe("passed");
      expect(evidence?.scratchpad).toEqual([
        expect.objectContaining({ title: TODO, status: "done" }),
      ]);
      expect(evidence?.memoryDocuments?.["bot:MEMORY.md"]).toContain("Marta");
    } finally {
      await model.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 40_000);
});
