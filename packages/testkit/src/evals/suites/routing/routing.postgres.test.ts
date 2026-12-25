import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelEmulatorStep } from "../../../model-emulator.js";
import { startModelEmulator } from "../../../model-emulator.js";
import type { EvalCase, Evidence } from "../../cases.js";
import { runTrial } from "../../runner.js";
import { EvalSandboxProvider } from "../../sandbox.js";
import type { ObservedToolCall } from "../../tool-calls.js";
import { observeToolCalls } from "../../tool-calls.js";
import { ROUTING_CASES } from "./cases.js";

const databaseAvailable = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!databaseAvailable)("routing through product inboxes", () => {
  it.each(["shift", "dynamic", "fanout-10"])(
    "observes every receipt and wake in %s without running a receiver model",
    async (id) => {
      const scenario = ROUTING_CASES.find((c) => c.id === `routing-${id}-message`)!;
      const plan = scenario.routing!;
      const steps = plan.turns.flatMap(({ payload, recipients }, index): ModelEmulatorStep[] => [
        {
          expect(request) {
            const tools = request.tools!.map((t) => t.function.name);
            expect(tools).toContain("message_bot");
            const text = JSON.stringify(request.messages);
            if (id === "dynamic") {
              const directory = text
                .slice(text.lastIndexOf("<teammate_directory>"))
                .split("</teammate_directory>")[0]!;
              expect(directory).toContain("Receive all completed orders.");
              expect(directory.includes("Receive completed orders when flagged is true.")).toBe(
                index === 1 || index === 2,
              );
              expect(JSON.stringify(request.tools)).toContain("list_fleet");
            }
            if (id === "shift" && index === 2)
              expect(
                JSON.stringify(request.messages.findLast((m) => m.role === "user")?.content),
              ).toContain("teammate: Drew.");
          },
          response(request) {
            const text = JSON.stringify(request.messages);
            return {
              type: "tools",
              calls: recipients.map((name) => ({
                id: `send-${index}-${name}`,
                name: "message_bot",
                arguments: {
                  bot_id: text.split(`- ${name} (id: `)[1]?.split(")")[0],
                  intent: "fyi",
                  message: JSON.stringify(payload),
                },
              })),
            };
          },
        },
        {
          expect(request) {
            expect(request.messages.at(-1)?.role).toBe("tool");
          },
          response: { type: "text", text: "Sent." },
        },
      ]);
      const result = await scriptedRouting(scenario, steps);
      const observed = (result.evidence as Evidence).routingSteps!;
      const count = id === "dynamic" ? 9 : id === "shift" ? 6 : 10;
      expect(observed.flatMap((s) => s.deliveries)).toHaveLength(count);
      expect(result.toolCalls).toBe(count);
      expect(result.stepAccounting?.steps.map((s) => s.modelCalls)).toEqual(
        plan.turns.map(() => 2),
      );
      expect(result.stepAccounting?.background.unattributed.modelCalls).toBe(0);
      if (id === "dynamic") {
        expect(observed.map((s) => s.changes.length)).toEqual([2, 1, 0, 1]);
        const ordersFor = (name: string) =>
          observed.flatMap((s) => s.deliveries.filter((d) => d.to === name).map((d) => d.payload));
        const orders = [
          { orderId: "o1", flagged: true },
          { orderId: "o2", flagged: true },
          { orderId: "o3", flagged: false },
          { orderId: "o4", flagged: true },
        ];
        expect(ordersFor("Inventory")).toEqual(orders);
        expect(ordersFor("Finance")).toEqual(orders);
        expect(ordersFor("Risk")).toEqual([orders[1]]);
      }
    },
    90_000,
  );
});

async function scriptedRouting(scenario: EvalCase, steps: ModelEmulatorStep[]) {
  const apiKey = "offline-routing-eval";
  const model = await startModelEmulator({ apiKey, steps });
  const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-routing-eval-"));
  try {
    const { createApp } = await import("@rakazo/api/app");
    const { PiAgentRuntime } = await import("@rakazo/adapters");
    const result = await runTrial(scenario, 1, {
      connection: {
        provider: model.model.provider,
        modelId: model.model.id,
        baseUrl: model.baseUrl,
        apiKey,
        contextWindow: 160_000,
        maxTokens: 4096,
      },
      timeoutMs: 60_000,
      maxToolCalls: 16,
      createApp: async (composio, messaging, witnesses) => {
        const toolCallObservations: ObservedToolCall[] = [];
        const handles = await createApp({
          runtime: witnesses.wrapRuntime(
            observeToolCalls(new PiAgentRuntime(), toolCallObservations, []),
          ),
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
          encryptionKey: "offline-message-eval-encryption-key-32",
        });
        return { ...handles, toolCallObservations };
      },
    });
    model.assertComplete();
    expect(
      result.status,
      JSON.stringify({ reason: result.reason, criteria: result.criteria }),
    ).toBe("passed");
    return result;
  } finally {
    await model.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}
