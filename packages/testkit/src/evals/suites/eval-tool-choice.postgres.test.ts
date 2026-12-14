import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ModelEmulatorRequest, ModelEmulatorStep } from "../../model-emulator.js";
import { startModelEmulator } from "../../model-emulator.js";
import { runTrial } from "../runner.js";
import { EvalSandboxProvider } from "../sandbox.js";
import type { ObservedToolCall } from "../tool-calls.js";
import { observeToolCalls } from "../tool-calls.js";
import { TOOL_CHOICE_CASES } from "./tool-choice-cases.js";

const databaseAvailable = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const fixtureKey = "offline-tool-choice-eval-key";

const answered = (id: string) => (request: ModelEmulatorRequest) =>
  expect(request.messages.findLast((m) => m.role === "tool")?.tool_call_id).toBe(id);
const ask = (id: string, before: (request: ModelEmulatorRequest) => void): ModelEmulatorStep => ({
  expect: before,
  response: {
    type: "tool",
    id,
    name: "ask_user",
    arguments: { question: "When are you going?", options: ["Spring", "Summer"] },
  },
});
const firstAsk = ask("first", (request) =>
  expect(JSON.stringify(request.messages)).toContain("Help me plan a trip"),
);
const plan: ModelEmulatorStep = {
  expect: answered("first"),
  response: { type: "text", text: "Day 1: Alfama. Day 2: Belém. Day 3: Chiado. Day 4: Sintra." },
};

describe.skipIf(!databaseAvailable)("tool-choice eval through the product", () => {
  it.each([
    { name: "a card the earlier turn paused on", steps: () => [firstAsk, plan], pass: true },
    {
      name: "a card the final turn ends on",
      steps: () => [firstAsk, ask("offer", answered("first"))],
      pass: false,
    },
  ])(
    "grades only $name against the final turn",
    async ({ steps, pass }) => {
      const scenario = TOOL_CHOICE_CASES.find((c) => c.id === "ask-no-offer-card")!;
      const model = await startModelEmulator({ apiKey: fixtureKey, steps: steps() });
      const dataDir = await mkdtemp(path.join(tmpdir(), "autobots-tool-choice-eval-"));
      try {
        const { createApp } = await import("@autobots/api/app");
        const { PiAgentRuntime } = await import("@autobots/adapters");
        const result = await runTrial(scenario, 1, {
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
          createApp: async (composio, messaging) => {
            const toolCallObservations: ObservedToolCall[] = [];
            const handles = await createApp({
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
              encryptionKey: "offline-tool-choice-eval-encryption-key-32",
            });
            return { ...handles, toolCallObservations };
          },
        });
        model.assertComplete();
        expect(result.criteria).toContainEqual({ id: "does not call ask_user", pass });
        expect(result.cleanupFailed).toBe(false);
      } finally {
        await model.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    },
    40_000,
  );
});
