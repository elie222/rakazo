import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentRunRequest,
  AgentRuntime,
  AgentRuntimeEvent,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpAgentDescriptor } from "./acp-agent.js";
import { closeAllWarmConnections, warmPoolSize } from "./acp-pool.js";
import { acpAgentRuntime } from "./acp-runtime.js";
import {
  findSession,
  keepSession,
  noteReplyElsewhere,
  resetSessionStoreForTest,
  sessionKey,
  takeReplyElsewhere,
} from "./acp-sessions.js";

const FAKE_AGENT = fileURLToPath(new URL("./fake-acp-agent.test-support.mjs", import.meta.url));

const TOOLS: ConnectorTool[] = [
  {
    name: "get_weather",
    description: "Get the weather for a city.",
    inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    readOnly: true,
  },
];

type Recorded = { type: string; [key: string]: unknown };

let dir: string;
let recordFile: string;

function pooledDescriptor(overrides: Partial<AcpAgentDescriptor> = {}): AcpAgentDescriptor {
  return {
    id: "fake-pooled-agent",
    label: "Fake pooled agent",
    command: process.execPath,
    notInstalled: "Fake pooled agent is not installed.",
    idlePool: { idleMs: 60_000, maxIdle: 2 },
    async launch({ files, instructions, toolServer, env }) {
      return { args: [FAKE_AGENT, recordFile, files, instructions, toolServer], env };
    },
    toolCallName: (server, tool) => `${server}_${tool}`,
    ...overrides,
  };
}

const fallback: AgentRuntime = {
  describe: () => ({ id: "fallback" }) as never,
  abort: vi.fn(async () => {}),
  async *run() {
    yield { type: "text", text: "from fallback" };
    yield { type: "done" };
  },
};

function makeRequest(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    botId: "bot-pool",
    threadId: `thread-${randomUUID()}`,
    runId: randomUUID(),
    prompt: "hello",
    instructions: "You are Pip.",
    history: [],
    tools: TOOLS,
    usageOperationKind: "answer",
    model: { provider: "fake-pooled-agent", id: "fake/large" },
    executeTool: vi.fn(async () => ({ forecast: "sunny" })),
    ...overrides,
  };
}

async function collect(runtime: AgentRuntime, input: AgentRunRequest) {
  const events: AgentRuntimeEvent[] = [];
  for await (const event of runtime.run(input, {})) events.push(event);
  return {
    events,
    text: events.map((e) => (e.type === "text" ? e.text : "")).join(""),
  };
}

function recorded(): Recorded[] {
  if (!existsSync(recordFile)) return [];
  return readFileSync(recordFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Recorded);
}

function requests(method: string) {
  return recorded().filter((e) => e.type === "request" && e.method === method);
}

const allowed = async () => undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rakazo-acp-pool-test-"));
  recordFile = join(dir, "record.jsonl");
  resetSessionStoreForTest();
});

afterEach(async () => {
  await closeAllWarmConnections();
  resetSessionStoreForTest();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("ACP idle connection pool", () => {
  it("reuses the live process across turns without session/resume and swaps tool handlers", async () => {
    const runtime = acpAgentRuntime(fallback, pooledDescriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;

    const exec1 = vi.fn(async () => ({ forecast: "rainy" }));
    const turn1 = await collect(
      runtime,
      makeRequest({ threadId, prompt: "What is the weather?", executeTool: exec1 }),
    );
    expect(turn1.text).toContain("rainy");
    expect(warmPoolSize("fake-pooled-agent")).toBe(1);

    const exec2 = vi.fn(async () => ({ forecast: "snowy" }));
    const turn2 = await collect(
      runtime,
      makeRequest({ threadId, prompt: "Check the weather again", executeTool: exec2 }),
    );
    expect(turn2.text).toContain("snowy");
    expect(exec1).toHaveBeenCalledTimes(1);
    expect(exec2).toHaveBeenCalledTimes(1);

    // Same live process handled both turns: 1 initialize, 1 session/new, 0 session/resume, 2 prompts.
    expect(requests("initialize")).toHaveLength(1);
    expect(requests("session/new")).toHaveLength(1);
    expect(requests("session/resume")).toHaveLength(0);
    expect(requests("session/prompt")).toHaveLength(2);
  });

  it("evicts and respawns via session/resume when instructions or model change", async () => {
    const runtime = acpAgentRuntime(fallback, pooledDescriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;

    await collect(runtime, makeRequest({ threadId, instructions: "v1" }));
    expect(requests("initialize")).toHaveLength(1);
    expect(requests("session/resume")).toHaveLength(0);

    // Changed instructions must invalidate the warm process and resume cleanly.
    await collect(runtime, makeRequest({ threadId, instructions: "v2" }));
    expect(requests("initialize")).toHaveLength(2);
    expect(requests("session/resume")).toHaveLength(1);

    // Changed model must also invalidate the warm process.
    await collect(
      runtime,
      makeRequest({
        threadId,
        instructions: "v2",
        model: { provider: "fake-pooled-agent", id: "fake/default" },
      }),
    );
    expect(requests("initialize")).toHaveLength(3);
    expect(requests("session/resume")).toHaveLength(2);
  });

  it("enforces maxIdle LRU cap and TTL eviction", async () => {
    const runtime = acpAgentRuntime(
      fallback,
      pooledDescriptor({ idlePool: { idleMs: 250, maxIdle: 1 } }),
      { accessCheck: allowed },
    );

    const t1 = `thread-${randomUUID()}`;
    const t2 = `thread-${randomUUID()}`;
    await collect(runtime, makeRequest({ threadId: t1 }));
    expect(warmPoolSize("fake-pooled-agent")).toBe(1);

    // Second thread evicts t1 due to maxIdle=1.
    await collect(runtime, makeRequest({ threadId: t2 }));
    expect(warmPoolSize("fake-pooled-agent")).toBe(1);

    // Wait past idleMs=250 -> t2 is evicted automatically.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(warmPoolSize("fake-pooled-agent")).toBe(0);
  });

  it("honors RAKAZO_ACP_IDLE_POOL_MS=0 to disable pooling", async () => {
    vi.stubEnv("RAKAZO_ACP_IDLE_POOL_MS", "0");
    const runtime = acpAgentRuntime(fallback, pooledDescriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;

    await collect(runtime, makeRequest({ threadId }));
    expect(warmPoolSize("fake-pooled-agent")).toBe(0);
    await collect(runtime, makeRequest({ threadId }));
    expect(requests("initialize")).toHaveLength(2);
    expect(requests("session/resume")).toHaveLength(1);
  });
});

describe("ACP session disk persistence", () => {
  it("survives simulated worker restart and restores session state", () => {
    const storeFile = join(dir, "sessions.json");
    vi.stubEnv("RAKAZO_ACP_SESSIONS_FILE", storeFile);

    const key = sessionKey("antigravity-cli", "bot-1", "thread-1");
    const imgCounts = new Map<string, Map<string, number>>([["msg-1", new Map([["hash-a", 2]])]]);
    keepSession(key, {
      id: "ses-persisted-123",
      cwd: "/tmp/cwd-1",
      seen: new Set(["msg-1", "msg-2"]),
      imaged: imgCounts,
      context: new Set(["ctx-1"]),
      replies: new Set(["rep-1"]),
      usedAt: Date.now(),
    });
    noteReplyElsewhere(key);
    expect(existsSync(storeFile)).toBe(true);

    // Wipe in-memory state to simulate rakazo-src-worker restart.
    resetSessionStoreForTest();

    const restored = findSession(key);
    expect(restored?.id).toBe("ses-persisted-123");
    expect(restored?.cwd).toBe("/tmp/cwd-1");
    expect([...(restored?.seen ?? [])]).toEqual(["msg-1", "msg-2"]);
    expect(restored?.imaged.get("msg-1")?.get("hash-a")).toBe(2);
    expect([...(restored?.context ?? [])]).toEqual(["ctx-1"]);
    expect([...(restored?.replies ?? [])]).toEqual(["rep-1"]);
    expect(takeReplyElsewhere(key)).toBe(true);
    expect(takeReplyElsewhere(key)).toBe(false);
  });
});
