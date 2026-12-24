import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { routineTimerNonce } from "./routine-coalescing.js";
import { prepareRoutineScript } from "./routine-script.js";

const CODE = "return 1";

function harness() {
  const state: { routineScript?: string } = {};
  const ctx = {
    run: {
      trigger: "routine",
      userId: "one",
      spaceId: "space",
      botId: "bot",
      threadId: "thread",
      routineId: "timer",
      clientNonce: routineTimerNonce("timer", "2026-01-01T08:00:00.000Z"),
      createdAt: new Date("2026-01-02T08:00:00.000Z"),
    },
    fence: 1,
    source: {},
    thread: { historyCompactionGeneration: 0 },
    bot: { instructions: "Be brief." },
    secrets: [],
    state,
    deps: {
      prisma: {
        run: {
          findFirst: async () => ({
            status: "completed",
            task: { routineScript: state.routineScript },
          }),
        },
      },
    },
  } as unknown as RunContext;
  const request = {
    model: { provider: "openai", id: "m", connectionId: null },
    tools: [{ name: "inbox" }],
  } as unknown as AgentRunRequest;
  return { ctx, request };
}

async function saved(ctx: RunContext, request: AgentRunRequest, prompt = "Daily summary") {
  const prepared = await prepareRoutineScript(ctx, request, prompt);
  expect(prepared).toBeDefined();
  return prepared!;
}

describe("prepareRoutineScript operator rules", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps a saved script only while the effective operator rules stay the same", async () => {
    // Upstream now requires the configured runtime to be a real executable file.
    vi.stubEnv("CODE_MODE_DENO", process.execPath);
    const { ctx, request } = harness();

    const first = await saved(ctx, request);
    expect(first.code).toBeUndefined();
    first.save(CODE);
    expect((await saved(ctx, request)).code).toBe(CODE);

    vi.stubEnv("RAKAZO_OPERATOR_INSTRUCTIONS", "Do not read inboxes.");
    const changed = await saved(ctx, request);
    expect(changed.code).toBeUndefined();
    changed.save(CODE);
    expect((await saved(ctx, request)).code).toBe(CODE);

    vi.stubEnv("RAKAZO_OPERATOR_INSTRUCTIONS", "  Do not read inboxes.  ");
    expect((await saved(ctx, request)).code).toBe(CODE);

    vi.stubEnv("RAKAZO_OPERATOR_INSTRUCTIONS", "Read inboxes freely.");
    expect((await saved(ctx, request)).code).toBeUndefined();
  });
});
