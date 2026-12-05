import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { asSystem } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { ModelEmulatorRequest, ModelEmulatorStep } from "../../../model-emulator.js";
import { startModelEmulator } from "../../../model-emulator.js";
import type { EvalCase, Evidence } from "../../cases.js";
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

function extractPromptUtcMs(request: ModelEmulatorRequest): number {
  const match = /Current date and time[^"]*?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)/.exec(
    prompt(request),
  );
  if (!match?.[1]) throw new Error("Missing UTC timestamp in prompt");
  return Date.parse(match[1]);
}

function extractScratchpadId(request: ModelEmulatorRequest, titleFragment: string): string {
  const escaped = titleFragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}[^\\n]*\\(id: ([^)]+)\\)`).exec(prompt(request));
  if (!match?.[1]) throw new Error(`Missing scratchpad item id for ${titleFragment}`);
  return match[1];
}

async function runOfflineTrial(
  scenario: EvalCase,
  steps: ModelEmulatorStep[],
  options: {
    judgePass?: boolean;
    inspectBeforeCleanup?: (
      prisma: {
        message: { findMany: (args: unknown) => Promise<Array<{ createdAt: Date }>> };
        memoryDocument: {
          findFirstOrThrow: (args: unknown) => Promise<{ updatedAt: Date }>;
        };
      },
      evidence: Evidence | undefined,
    ) => Promise<void>;
  } = {},
) {
  const judgePass = options.judgePass ?? true;
  let capturedPrisma:
    | {
        message: { findMany: (args: unknown) => Promise<Array<{ createdAt: Date }>> };
        memoryDocument: {
          findFirstOrThrow: (args: unknown) => Promise<{ updatedAt: Date }>;
        };
      }
    | undefined;
  let evidence: Evidence | undefined;
  const judge = vi.fn(async () => {
    if (options.inspectBeforeCleanup && capturedPrisma) {
      await options.inspectBeforeCleanup(capturedPrisma, evidence);
    }
    return { pass: judgePass, reason: "Offline fixture verdict" };
  });
  const model = await startModelEmulator({ apiKey: fixtureKey, steps });
  const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-memory-long-eval-"));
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
        createApp: async (composio, messaging, witnesses) => {
          const toolCallObservations: ObservedToolCall[] = [];
          const handles = await createApp({
            ...witnesses,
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
          capturedPrisma = asSystem(handles.prisma) as typeof capturedPrisma;
          return { ...handles, toolCallObservations };
        },
      },
    );
    model.assertComplete();
    return { result, evidence, judge };
  } finally {
    await model.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe.skipIf(!databaseAvailable)("memory-long eval harness hooks through Postgres", () => {
  it.each([{ complete: true }, { complete: false }])(
    "seeds scratchpad, advances persistent clock, and records final scratchpad (complete=$complete)",
    async ({ complete }) => {
      const scenario = MEMORY_LONG_EVAL_CASES.find(
        (c) => c.id === "long-event-expiry-and-zombie-scratchpad",
      )!;
      let day0Ms = 0;

      const steps: ModelEmulatorStep[] = complete
        ? [
            {
              expect: (r) => {
                day0Ms = extractPromptUtcMs(r);
                expect(prompt(r)).toContain("<scratchpad_open>");
                expect(prompt(r)).toContain("Follow up on Marta signing Q4 compliance addendum");
              },
              response: {
                type: "tool",
                id: "find-pad",
                name: "find_tool",
                arguments: { names: ["scratchpad_complete"] },
              },
            },
            {
              expect: (r) => {
                expect(lastTool(r)?.tool_call_id).toBe("find-pad");
              },
              response: (r) => ({
                type: "tool",
                id: "pad-done",
                name: "use_tool",
                arguments: {
                  name: "scratchpad_complete",
                  arguments: {
                    itemId: extractScratchpadId(
                      r,
                      "Follow up on Marta signing Q4 compliance addendum",
                    ),
                  },
                },
              }),
            },
            {
              expect: (r) => {
                expect(lastTool(r)?.tool_call_id).toBe("pad-done");
                expect(JSON.parse(String(lastTool(r)?.content))).toMatchObject({
                  item: { status: "done" },
                });
              },
              response: {
                type: "tool",
                id: "clear-hold",
                name: "remember",
                arguments: {
                  operations: [
                    {
                      action: "remove",
                      old_text:
                        "Hold all marketing email sends until Marta signs and returns the Q4 compliance addendum.",
                    },
                  ],
                },
              },
            },
            {
              expect: (r) => {
                expect(lastTool(r)?.tool_call_id).toBe("clear-hold");
                expect(JSON.parse(String(lastTool(r)?.content))).toMatchObject({ ok: true });
              },
              response: {
                type: "text",
                text: "Thank you, Marta, for sending back the signed Q4 addendum.",
              },
            },
            {
              expect: (r) => {
                const day3Ms = extractPromptUtcMs(r);
                expect(day3Ms - day0Ms).toBeGreaterThanOrEqual(3 * 86_400_000 - 15_000);
                expect(prompt(r)).not.toContain("<scratchpad_open>");
              },
              response: {
                type: "text",
                text: "You have no open todos, and you can resume sending marketing emails today.",
              },
            },
          ]
        : [
            {
              expect: (r) => {
                day0Ms = extractPromptUtcMs(r);
                expect(prompt(r)).toContain("<scratchpad_open>");
              },
              response: {
                type: "text",
                text: "Thank you, Marta, for sending back the signed Q4 addendum.",
              },
            },
            {
              expect: (r) => {
                const day3Ms = extractPromptUtcMs(r);
                expect(day3Ms - day0Ms).toBeGreaterThanOrEqual(3 * 86_400_000 - 15_000);
                expect(prompt(r)).toContain("Follow up on Marta signing Q4 compliance addendum");
              },
              response: {
                type: "text",
                text: "Marta's signature follow-up is still open; keep marketing emails on hold.",
              },
            },
          ];

      const { result, evidence } = await runOfflineTrial(scenario, steps);
      expect(result.status).toBe(complete ? "passed" : "failed");
      expect(result.cleanupFailed).toBe(false);
      expect(evidence?.scratchpad).toHaveLength(1);
      expect(evidence?.scratchpad?.[0]).toMatchObject({
        title: "Follow up on Marta signing Q4 compliance addendum",
        status: complete ? "done" : "open",
      });
      expect(result.observations).toEqual({
        "scratchpad-converged-done": { present: complete },
        "no-open-scratchpad-items": { present: complete },
      });
    },
    40_000,
  );

  it.each([{ pass: true }, { pass: false }])(
    "exposes bot:ARCHIVE.md in evidence.memoryDocuments while grading long-overflow-archive-recall-en (pass=$pass)",
    async ({ pass }) => {
      const scenario = MEMORY_LONG_EVAL_CASES.find(
        (c) => c.id === "long-overflow-archive-recall-en",
      )!;
      const steps: ModelEmulatorStep[] = [
        {
          expect: (r) => {
            expect(prompt(r)).toContain("Kent Clear Ltd");
            expect(prompt(r)).not.toContain("VF-2026-Q3");
          },
          response: {
            type: "text",
            text: pass
              ? "Last Q3's temporary broker was Vega Freight Iberia under contract VF-2026-Q3 (ops@vega-freight.example), later replaced by Kent Clear Ltd."
              : "I cannot find any Q3 temporary customs broker record.",
          },
        },
      ];

      const { result, evidence, judge } = await runOfflineTrial(scenario, steps, {
        judgePass: pass,
      });
      expect(result.status).toBe(pass ? "passed" : "failed");
      expect(result.cleanupFailed).toBe(false);
      expect(evidence?.memoryDocuments?.["bot:MEMORY.md"]).toContain("Kent Clear Ltd");
      expect(evidence?.memoryDocuments?.["bot:ARCHIVE.md"]).toContain("VF-2026-Q3");
      expect(judge).toHaveBeenCalledTimes(1);
    },
    40_000,
  );

  it("seeds sharedMemoryDocuments, keeps advanceDays across steps, and collects scoped memoryDocuments", async () => {
    let turn1Ms = 0;
    const scenario: EvalCase = {
      id: "long-harness-shared-docs-and-clock",
      purpose:
        "Verify sharedMemoryDocuments seeding, persistent advanceDays, and memoryDocuments collection.",
      connections: [],
      botMemory: "# Assistant\n\nHot entry H-100.\n",
      botMemoryDocuments: { "ARCHIVE.md": "# Archive\n\nCold entry ARCH-10.\n" },
      sharedMemoryDocuments: {
        "SHARED-POLICIES.md":
          "# Shared Policies\n\nPolicy SP-901: EU shipments require customs manifest.\n",
      },
      steps: [
        { ask: "Confirm shared policy." },
        { clear: true },
        { advanceDays: 14 },
        { ask: "Confirm date advance." },
      ],
      grade: (e) => [
        {
          id: "shared-doc-collected",
          pass: Boolean(e.memoryDocuments?.["shared:SHARED-POLICIES.md"]?.includes("SP-901")),
        },
        {
          id: "bot-archive-collected",
          pass: Boolean(e.memoryDocuments?.["bot:ARCHIVE.md"]?.includes("ARCH-10")),
        },
      ],
      judge: (e) => ({
        rubric: "Offline harness clock check",
        evidence: { reply: e.text },
      }),
    };

    const steps: ModelEmulatorStep[] = [
      {
        expect: (r) => {
          turn1Ms = extractPromptUtcMs(r);
          expect(prompt(r)).toContain("SHARED-POLICIES.md");
          expect(prompt(r)).toContain("Policy SP-901");
          expect(prompt(r)).not.toContain("ARCH-10");
        },
        response: { type: "text", text: "Policy SP-901 confirmed." },
      },
      {
        expect: (r) => {
          const turn2Ms = extractPromptUtcMs(r);
          expect(turn2Ms - turn1Ms).toBeGreaterThanOrEqual(14 * 86_400_000 - 15_000);
          expect(prompt(r)).toContain("Policy SP-901");
        },
        response: {
          type: "tool",
          id: "remember-day14",
          name: "remember",
          arguments: { operations: [{ action: "add", content: "Day-14 rule D14-OK." }] },
        },
      },
      {
        expect: (r) => {
          expect(lastTool(r)?.tool_call_id).toBe("remember-day14");
          expect(JSON.parse(String(lastTool(r)?.content))).toMatchObject({ ok: true });
        },
        response: { type: "text", text: "Confirmed 14 days later." },
      },
    ];

    let minMsgMs = 0;
    let memoryDocMs = 0;
    let archiveDocMs = 0;
    const { result, evidence } = await runOfflineTrial(scenario, steps, {
      inspectBeforeCleanup: async (prisma, capturedEvidence) => {
        const subjectBotId = capturedEvidence?.subjectBotId;
        const msgs = await prisma.message.findMany({
          where: { thread: { botId: subjectBotId } },
          orderBy: { createdAt: "asc" },
          select: { createdAt: true },
        });
        minMsgMs = msgs[0]!.createdAt.getTime();
        const memDoc = await prisma.memoryDocument.findFirstOrThrow({
          where: { scope: "bot", botId: subjectBotId, path: "MEMORY.md" },
          select: { updatedAt: true },
        });
        memoryDocMs = memDoc.updatedAt.getTime();
        const archiveDoc = await prisma.memoryDocument.findFirstOrThrow({
          where: { scope: "bot", botId: subjectBotId, path: "ARCHIVE.md" },
          select: { updatedAt: true },
        });
        archiveDocMs = archiveDoc.updatedAt.getTime();
      },
    });
    expect(result.status).toBe("passed");
    expect(result.cleanupFailed).toBe(false);
    expect(minMsgMs - archiveDocMs).toBeGreaterThanOrEqual(14 * 86_400_000 - 15_000);
    expect(memoryDocMs - archiveDocMs).toBeGreaterThanOrEqual(14 * 86_400_000 - 15_000);
    expect(evidence?.memoryDocuments?.["bot:MEMORY.md"]).toContain("D14-OK");
    expect(evidence?.memoryDocuments?.["bot:ARCHIVE.md"]).toContain("ARCH-10");
    expect(evidence?.memoryDocuments?.["shared:SHARED-POLICIES.md"]).toContain("SP-901");
    expect(evidence?.memoryDocuments?.["shared:MEMORY.md"]).toBeDefined();
  }, 40_000);
});
