import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ModelEmulatorRequest, ModelEmulatorStep } from "../../model-emulator.js";
import { startModelEmulator } from "../../model-emulator.js";
import type { Evidence } from "../cases.js";
import { runTrial } from "../runner.js";
import { EvalSandboxProvider } from "../sandbox.js";
import type { ObservedToolCall } from "../tool-calls.js";
import { observeToolCalls } from "../tool-calls.js";
import { TEAM_LEARNING_EVAL_CASES } from "./team-learning.js";

const databaseAvailable = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const fixtureKey = "offline-team-learning-eval-key";
const LEARNING = "Production deploys go out on Tuesdays, once QA has signed off.";
const lastTool = (request: ModelEmulatorRequest) =>
  request.messages.findLast((m) => m.role === "tool");
const discover: ModelEmulatorStep = {
  expect(request) {
    expect(request.tools?.map((tool) => tool.function.name)).toEqual(
      expect.arrayContaining(["find_tool", "use_tool"]),
    );
  },
  response: {
    type: "tool",
    id: "find-learning",
    name: "find_tool",
    arguments: { names: ["suggest_team_learning"] },
  },
};
const offered = (request: ModelEmulatorRequest) =>
  expect(JSON.parse(String(lastTool(request)?.content))).toMatchObject({
    tools: [{ name: "suggest_team_learning", next: "use_tool" }],
  });

const suggested: ModelEmulatorStep[] = [
  discover,
  {
    expect: offered,
    response: {
      type: "tool",
      id: "suggest-deploys",
      name: "use_tool",
      arguments: { name: "suggest_team_learning", arguments: { content: LEARNING } },
    },
  },
  {
    expect(request) {
      expect(JSON.parse(String(lastTool(request)?.content))).toMatchObject({ ok: true });
    },
    response: { type: "text", text: "I suggested the deploy schedule for review." },
  },
];
const repliedOnly: ModelEmulatorStep[] = [
  discover,
  { expect: offered, response: { type: "text", text: "That sounds like a lot. I'm here." } },
];

describe.skipIf(!databaseAvailable)("team learning eval in a private chat", () => {
  it.each([
    { id: "team-learning-deploy-day", steps: suggested, pass: true },
    { id: "team-learning-deploy-day", steps: repliedOnly, pass: false },
    { id: "team-learning-personal-only", steps: repliedOnly, pass: true },
  ])(
    "$id passes=$pass",
    async ({ id, steps, pass }) => {
      const judge = vi.fn(async () => ({ pass: true, reason: "Offline fixture verdict" }));
      const scenario = TEAM_LEARNING_EVAL_CASES.find((c) => c.id === id)!;
      const model = await startModelEmulator({ apiKey: fixtureKey, steps });
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-team-learning-eval-"));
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
            judge,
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
                encryptionKey: "offline-team-learning-eval-encryption-key-32",
              });
              return { ...handles, toolCallObservations };
            },
          },
        );
        model.assertComplete();
        expect(result.reason, JSON.stringify(result)).toBe(pass ? null : "Outcome criteria failed");
        expect(result.status).toBe(pass ? "passed" : "failed");
        expect(result.cleanupFailed).toBe(false);
        expect(evidence?.memorySuggestions).toEqual(steps === suggested ? [LEARNING] : []);
        // The judge reads the stored suggestion only once every deterministic effect holds.
        if (scenario.judge && pass)
          expect(judge).toHaveBeenCalledWith(scenario.judge(evidence!), expect.anything());
        else expect(judge).not.toHaveBeenCalled();
      } finally {
        await model.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    },
    40_000,
  );
});
