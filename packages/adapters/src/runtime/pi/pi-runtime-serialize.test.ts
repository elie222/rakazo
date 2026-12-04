import type { Model } from "@earendil-works/pi-ai";
import { getLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { selectBuiltinToolsForRun } from "../../runs/tools/run-tool-selection.js";
import { createRuntimeModels } from "./pi-runtime-models.js";
import {
  acquireRunSavedToolResultStore,
  createSavedToolResultStore,
  readSavedToolResult,
} from "./tools/pi-runtime-saved-results.js";
import { createQueue, serializeToolResult, toAgentTools } from "./tools/pi-runtime-tools.js";

describe("serializeToolResult", () => {
  const skill = {
    name: "large-skill",
    description: "Large skill",
    source: "user",
    readOnly: false,
    content: `---\nname: large-skill\n---\n${"1. Step kept for skill_update.\n".repeat(600)}`,
  };

  it.each(["current", "retrieval"] as const)(
    "returns a large skill read verbatim with the %s strategy",
    (strategy) => {
      const text = serializeToolResult(skill, strategy, "skill_read", { name: skill.name });
      expect(text.length).toBeGreaterThan(12_000);
      expect(JSON.parse(text)).toEqual(skill);
    },
  );

  it.each(["current", "retrieval"] as const)(
    "keeps a full child read and its version with %s context",
    (strategy) => {
      const listing = {
        bot: { id: "child", instructionsVersion: "v2", instructions: "x".repeat(20_000) },
        bots: [],
        groups: [],
        sections: [],
        truncated: false,
      };
      expect(
        JSON.parse(serializeToolResult(listing, strategy, "list_fleet", { bot_id: "child" })),
      ).toEqual(listing);
    },
  );

  it.each(["current", "retrieval"] as const)(
    "passes every page of a settings read whole with the %s strategy",
    (strategy) => {
      const settingsPage = (instructions: string, offset: number, next: number | null) => ({
        name: "Bot",
        description: "",
        instructions,
        instructionsLength: 19_000,
        instructionsOffset: offset,
        instructionsNextOffset: next,
        avatar: "#8B5CF6",
        notifyOnFinish: false,
        dailyCheckIns: false,
        model: "Test Model (default)",
        thinkingLevel: "default",
        readAloud: false,
        voice: "default",
        models: [{ provider: "Test", ids: ["test/model-a", "test/model-b"], more: 3 }],
        thinkingLevels: ["low", "medium", "high"],
      });
      const text = "x".repeat(19_000);
      const pages = [
        settingsPage(text.slice(0, 8_000), 0, 8_000),
        settingsPage(text.slice(8_000, 16_000), 8_000, 16_000),
        settingsPage(text.slice(16_000), 16_000, null),
      ];
      for (const page of pages) {
        const serialized = serializeToolResult(page, strategy, "update_bot", {
          ...(page.instructionsOffset > 0 ? { instructions_offset: page.instructionsOffset } : {}),
        });
        expect(JSON.parse(serialized)).toEqual(page);
        expect(serialized.length).toBeLessThan(12_000);
      }
      expect(pages.map((page) => page.instructions).join("")).toBe(text);
    },
  );

  it("returns an opted-in MCP result verbatim", () => {
    const message = {
      body: `${"x".repeat(8_000)}https://sessions.example.test/join/abc${"y".repeat(8_000)}`,
    };
    const text = serializeToolResult(
      message,
      "retrieval",
      "mcp__mail__get_message",
      {},
      {
        ids: ["srv_mail"],
        slugs: ["mail"],
      },
    );
    expect(JSON.parse(text)).toEqual(message);
  });

  it("still bounds other large tool results", () => {
    const text = serializeToolResult({ output: "x".repeat(20_000) }, "current", "shell", {});
    expect(text.length).toBeLessThan(20_000);
  });

  it("saves oversized MCP results locally without overwriting upstream metadata fields", () => {
    const store = createSavedToolResultStore();
    const mcpPayload = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            entries: Array.from({ length: 80 }, (_, index) => ({
              id: `row-${index}`,
              notes: `Detailed description ${index} `.repeat(12),
            })),
          }),
        },
      ],
    };

    const retrievalText = serializeToolResult(
      mcpPayload,
      "retrieval",
      "mcp__crm__search_rows",
      { query: "all" },
      undefined,
      store,
    );
    expect(retrievalText.length).toBeLessThanOrEqual(12_000);
    const decoded = JSON.parse(retrievalText) as {
      contextTruncated: boolean;
      rakazoSavedResult: {
        id: string;
        shortenedBy: string;
        totalChars: number;
        note: string;
      };
    };
    expect(decoded.contextTruncated).toBe(true);
    expect(decoded.rakazoSavedResult).toMatchObject({
      shortenedBy: "rakazo",
      totalChars: mcpPayload.content[0]!.text.length,
    });
    expect(decoded.rakazoSavedResult.note).toContain("Tool result truncated by Rakazo");
    expect(decoded.rakazoSavedResult.note).toContain("read_tool_result");
    expect(store.get(decoded.rakazoSavedResult.id)?.text).toBe(mcpPayload.content[0]!.text);

    // A non-envelope structured result with upstream `toolResultId` / `totalChars` keeps them intact.
    const structuredPayload = {
      toolResultId: "upstream-keep",
      totalChars: 7,
      entries: Array.from({ length: 10 }, (_, index) => ({
        id: `row-${index}`,
        notes: `Detailed description ${index} `.repeat(120),
      })),
    };
    const structuredText = serializeToolResult(
      structuredPayload,
      "retrieval",
      "mcp__crm__list_records",
      {},
      undefined,
      store,
    );
    expect(structuredText.length).toBeLessThanOrEqual(12_000);
    const structuredDecoded = JSON.parse(structuredText) as {
      toolResultId: string;
      totalChars: number;
      rakazoSavedResult: { id: string; shortenedBy: string; totalChars: number };
    };
    expect(structuredDecoded.toolResultId).toBe("upstream-keep");
    expect(structuredDecoded.totalChars).toBe(7);
    expect(structuredDecoded.rakazoSavedResult.shortenedBy).toBe("rakazo");
    expect(structuredDecoded.rakazoSavedResult.totalChars).toBe(
      JSON.stringify(structuredPayload).length,
    );
    expect(store.get(structuredDecoded.rakazoSavedResult.id)?.text).toBe(
      JSON.stringify(structuredPayload),
    );

    const currentText = serializeToolResult(
      mcpPayload,
      "current",
      "mcp__crm__search_rows",
      { query: "all" },
      undefined,
      store,
    );
    expect(currentText.length).toBeLessThanOrEqual(12_000);
    expect(currentText).toContain("Tool result truncated by Rakazo");
    expect(currentText).toContain("read_tool_result");
  });

  it("caps fallback trailer output within TOOL_RESULT_TEXT_LIMIT when protected JSON exceeds inner budget", () => {
    const store = createSavedToolResultStore();
    const payload = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            entries: Array.from({ length: 450 }, (_, index) => ({
              id: `row-${index}`,
              notes: `Summary ${index}`,
            })),
          }),
        },
      ],
    };
    const truncated = serializeToolResult(
      payload,
      "retrieval",
      "mcp__crm__list_many",
      {},
      undefined,
      store,
    );
    expect(truncated.length).toBeLessThanOrEqual(12_000);
    const parsed = JSON.parse(truncated) as { rakazoSavedResult: { id: string; note: string } };
    expect(parsed.rakazoSavedResult.note).toContain("Tool result truncated by Rakazo");
    expect(store.get(parsed.rakazoSavedResult.id)?.text).toBe(payload.content[0]!.text);
  });

  it("saves plain string and MCP text envelopes unescaped without double-escaping chunks", () => {
    const store = createSavedToolResultStore();
    const rawLines = Array.from({ length: 400 }, (_, i) => `row ${i}: "quoted" \\\\ tail\n`).join(
      "",
    );
    const truncatedString = serializeToolResult(
      rawLines,
      "current",
      "mcp__crm__logs",
      {},
      undefined,
      store,
    );
    const stringIdMatch = /"id":\s*"([^"]+)"/.exec(truncatedString);
    expect(stringIdMatch?.[1]).toBeTruthy();
    const firstChunk = readSavedToolResult(store, { id: stringIdMatch![1]!, offset: 0, limit: 80 });
    expect(firstChunk).toMatchObject({
      totalChars: rawLines.length,
      content: rawLines.slice(0, 80),
    });

    const multiTextPayload = {
      content: [
        { type: "text", text: `first "${"a".repeat(8_000)}"` },
        { type: "text", text: `second\n"${"b".repeat(8_000)}"` },
      ],
      isError: false,
    };
    const truncatedMcp = serializeToolResult(
      multiTextPayload,
      "retrieval",
      "mcp__crm__notes",
      {},
      undefined,
      store,
    );
    const mcpDecoded = JSON.parse(truncatedMcp) as {
      rakazoSavedResult: { id: string; totalChars: number };
    };
    const expectedJoined = `${multiTextPayload.content[0]!.text}\n${multiTextPayload.content[1]!.text}`;
    expect(mcpDecoded.rakazoSavedResult.totalChars).toBe(expectedJoined.length);
    expect(store.get(mcpDecoded.rakazoSavedResult.id)?.text).toBe(expectedJoined);
  });

  it("preserves the oldest paused run store when resuming at the 64-run capacity limit", () => {
    const baseTime = 1_700_100_000_000;
    const runs = Array.from({ length: 64 }, (_, i) => `cap-resume-run-${i}-${Date.now()}`);
    let oldestSavedId = "";
    try {
      for (const [index, runId] of runs.entries()) {
        const lease = acquireRunSavedToolResultStore(runId, baseTime + index);
        const saved = lease.store.save("tool", `payload-${index}`);
        if (index === 0) oldestSavedId = saved!.id;
        lease.release(true, baseTime + index);
      }
      const resumed = acquireRunSavedToolResultStore(runs[0]!, baseTime + 1_000);
      expect(resumed.store.get(oldestSavedId)?.text).toBe("payload-0");
      resumed.release(false, baseTime + 1_000);
    } finally {
      for (const runId of runs) {
        acquireRunSavedToolResultStore(runId, baseTime + 2_000).release(false, baseTime + 2_000);
      }
    }
  });

  it("keeps paused output when an earlier overlapping pause releases before a sibling attempt ends", () => {
    const runId = `overlap-pause-first-${Date.now()}`;
    const attempt1 = acquireRunSavedToolResultStore(runId);
    const attempt2 = acquireRunSavedToolResultStore(runId);
    const saved = attempt1.store.save("tool", "overlap-pause-first-payload");
    expect(saved).toBeDefined();
    attempt1.release(true);
    attempt2.release(false);

    const resumed = acquireRunSavedToolResultStore(runId);
    expect(resumed.store.get(saved!.id)?.text).toBe("overlap-pause-first-payload");
    resumed.release(false);
  });

  it("logs raw JSON serialization failures and lets saved-store failures propagate", () => {
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined);
    try {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      expect(serializeToolResult(circular, "current", "mcp__crm__broken", {})).toBe("ok");
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }

    const brokenStore = {
      save: () => {
        throw new Error("store write failed");
      },
      get: () => undefined,
      totalChars: () => 0,
    };
    expect(() =>
      serializeToolResult(
        { text: "x".repeat(20_000) },
        "current",
        "mcp__crm__huge",
        {},
        undefined,
        brokenStore,
      ),
    ).toThrow("store write failed");
  });

  function createSerializeTestHost(
    executeTool: NonNullable<Parameters<typeof toAgentTools>[1]["request"]["executeTool"]>,
  ): Parameters<typeof toAgentTools>[1] {
    const models = createRuntimeModels();
    const model: Model<"openai-completions"> = {
      id: "m",
      name: "m",
      api: "openai-completions",
      provider: "test",
      baseUrl: "",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 0,
      maxTokens: 0,
    };
    return {
      signal: new AbortController().signal,
      queue: createQueue(),
      activeModel: {
        config: { provider: "test", id: "m" },
        models,
        model,
        cardMaxTokens: 0,
        apiKey: undefined,
      },
      models,
      model,
      apiKey: undefined,
      request: {
        botId: "b",
        threadId: "t",
        runId: "r-7454",
        prompt: "inspect items",
        instructions: "",
        history: [],
        tools: [],
        model: { provider: "test", id: "m" },
        contextStrategy: "retrieval",
        executeTool,
      },
      toolCallBudget: { count: 0, exceeded: false, limit: 0, inFlight: 0 },
      toolCallSeq: { value: 0 },
      providerToolCallIds: new Map(),
      abortTurn: () => undefined,
      pausePending: false,
      pendingShells: [],
    };
  }

  it("lets a run page through the saved full MCP result via use_tool without re-calling the MCP server", async () => {
    const rows = Array.from({ length: 260 }, (_, index) => ({
      id: `item-${index}`,
      summary: `Evidence record ${index} — ${"🚀".repeat(2)} ${"detail ".repeat(8)}`,
    }));
    const rawMcpResult = {
      content: [{ type: "text", text: JSON.stringify({ rows }) }],
    };
    const executeTool = vi.fn(async () => rawMcpResult);
    const builtins = selectBuiltinToolsForRun({
      graphicalToolsAllowed: false,
      groupId: null,
      trigger: "user",
      semanticMemoryEnabled: false,
      messagingChannelRun: false,
    });
    const mcpTool = {
      name: "mcp__tracker__list_items",
      description: "List tracker items",
      inputSchema: { type: "object", properties: { scope: { type: "string" } } },
    };

    const agentTools = toAgentTools([...builtins, mcpTool], createSerializeTestHost(executeTool));

    const mcpAgentTool = agentTools.find((tool) => tool.name === "mcp__tracker__list_items");
    const useTool = agentTools.find((tool) => tool.name === "use_tool");
    expect(mcpAgentTool).toBeDefined();
    expect(useTool).toBeDefined();

    const first = await mcpAgentTool!.execute(
      "call-mcp-1",
      { scope: "open" },
      new AbortController().signal,
    );
    const firstText = (first.content[0] as { type: "text"; text: string }).text;
    const firstJson = JSON.parse(firstText) as {
      contextTruncated: boolean;
      rakazoSavedResult: { id: string; shortenedBy: string };
    };
    expect(firstJson.contextTruncated).toBe(true);
    expect(firstJson.rakazoSavedResult.shortenedBy).toBe("rakazo");
    const savedId = firstJson.rakazoSavedResult.id;
    expect(savedId).toMatch(/^tr-[0-9a-f]{8}-\d+$/);
    expect(executeTool).toHaveBeenCalledTimes(1);

    let offset: number | undefined = 0;
    let reconstructed = "";
    let chunks = 0;
    while (offset !== undefined) {
      const pageResult = await useTool!.execute(
        `call-read-${chunks}`,
        { name: "read_tool_result", arguments: { id: savedId, offset } },
        new AbortController().signal,
      );
      const pageText = (pageResult.content[0] as { type: "text"; text: string }).text;
      expect(pageText.length).toBeLessThanOrEqual(12_000);
      const page = JSON.parse(pageText) as {
        id: string;
        content: string;
        truncated: boolean;
        nextOffset?: number;
      };
      reconstructed += page.content;
      offset = page.nextOffset;
      chunks += 1;
      expect(chunks).toBeLessThan(10);
    }

    expect(chunks).toBeGreaterThan(1);
    expect(JSON.parse(reconstructed)).toEqual({ rows });
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  it("falls back to standard shortening without referencing read_tool_result when the run omits it", async () => {
    const rawMcpResult = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            entries: Array.from({ length: 10 }, (_, index) => ({
              id: `row-${index}`,
              notes: `Detailed description ${index} `.repeat(120),
            })),
          }),
        },
      ],
    };
    const builtins = selectBuiltinToolsForRun({
      graphicalToolsAllowed: false,
      groupId: null,
      trigger: "user",
      semanticMemoryEnabled: false,
      messagingChannelRun: false,
      disabledBuiltinTools: ["read_tool_result"],
    });
    const mcpTool = {
      name: "mcp__tracker__list_items",
      description: "List tracker items",
      inputSchema: { type: "object", properties: {} },
    };
    const host = createSerializeTestHost(vi.fn(async () => rawMcpResult));
    const agentTools = toAgentTools([...builtins, mcpTool], host);
    const mcpAgentTool = agentTools.find((tool) => tool.name === "mcp__tracker__list_items")!;

    const result = await mcpAgentTool.execute("call-no-reader", {}, new AbortController().signal);
    const text = (result.content[0] as { type: "text"; text: string }).text;
    expect(host.savedToolResults).toBeUndefined();
    expect(text).not.toContain("rakazoSavedResult");
    expect(text).not.toContain("read_tool_result");
    expect(text).toContain("Tool result truncated by Rakazo");
  });

  it("evicts oldest saved entries at the 16-entry cap", () => {
    const store = createSavedToolResultStore();
    const ids: string[] = [];
    for (let i = 0; i < 18; i += 1) {
      ids.push(store.save("mcp__test__op", `entry-${i}`)!.id);
    }
    expect(store.get(ids[0]!)).toBeUndefined();
    expect(store.get(ids[1]!)).toBeUndefined();
    expect(store.get(ids[2]!)?.text).toBe("entry-2");
    expect(store.get(ids[17]!)?.text).toBe("entry-17");
  });

  it("isolates saved-result IDs across separate stores", () => {
    const firstStore = createSavedToolResultStore();
    const secondStore = createSavedToolResultStore();
    const firstId = firstStore.save("mcp__test__op", "first-run-output")!.id;
    const secondId = secondStore.save("mcp__test__other", "new-run-output")!.id;

    expect(firstId).not.toBe(secondId);
    expect(secondStore.get(firstId)).toBeUndefined();
  });

  it("reports missing IDs and out-of-range offsets cleanly", () => {
    const store = createSavedToolResultStore();
    const savedId = store.save("mcp__test__op", "short")!.id;

    expect(readSavedToolResult(store, { id: "tr-missing-1" })).toMatchObject({
      error: expect.stringContaining("not saved"),
    });
    expect(readSavedToolResult(store, { id: savedId, offset: 99 })).toMatchObject({
      error: expect.stringContaining("past the end"),
    });
  });

  it("snaps UTF-16 chunk boundaries cleanly without splitting surrogate pairs", () => {
    const store = createSavedToolResultStore();
    const emojiSaved = store.save("mcp__test__emoji", "A🚀B")!;

    const p1 = readSavedToolResult(store, { id: emojiSaved.id, offset: 0, limit: 2 }) as {
      content: string;
      nextOffset: number;
    };
    expect(p1.content).toBe("A");
    expect(p1.nextOffset).toBe(1);

    const p2 = readSavedToolResult(store, { id: emojiSaved.id, offset: 1, limit: 1 }) as {
      content: string;
      nextOffset: number;
    };
    expect(p2.content).toBe("🚀");
    expect(p2.nextOffset).toBe(3);

    const mid = readSavedToolResult(store, { id: emojiSaved.id, offset: 2, limit: 2 }) as {
      content: string;
      startOffset: number;
      nextOffset: number;
    };
    expect(mid.content).toBe("🚀");
    expect(mid.startOffset).toBe(1);
    expect(mid.nextOffset).toBe(3);

    const p3 = readSavedToolResult(store, { id: emojiSaved.id, offset: 3, limit: 1 }) as {
      content: string;
      truncated: boolean;
    };
    expect(p3.content).toBe("B");
    expect(p3.truncated).toBe(false);
  });

  it("marks truncated error results as failed instead of claiming success", () => {
    const store = createSavedToolResultStore();
    const mcpFailure = serializeToolResult(
      { isError: true, content: [{ type: "text", text: "stack ".repeat(4000) }] },
      "retrieval",
      "mcp__tracker__get_issue",
      {},
      undefined,
      store,
    );
    const decoded = JSON.parse(mcpFailure) as {
      rakazoSavedResult: { note: string };
    };
    expect(decoded.rakazoSavedResult.note).toContain("reported an error");
    expect(decoded.rakazoSavedResult.note).not.toContain("external call succeeded");

    const currentError = serializeToolResult(
      { error: "validation ".repeat(4000) },
      "current",
      "mcp__tracker__get_issue",
      {},
      undefined,
      store,
    );
    expect(currentError).toContain("reported an error");
    expect(currentError).not.toContain("external call succeeded");

    const okFalseError = serializeToolResult(
      { error: false, details: { error: "nested" }, data: "ok ".repeat(5000) },
      "retrieval",
      "mcp__tracker__get_issue",
      {},
      undefined,
      store,
    );
    const decodedOk = JSON.parse(okFalseError) as { rakazoSavedResult: { note: string } };
    expect(decodedOk.rakazoSavedResult.note).toContain("external call succeeded");
    expect(decodedOk.rakazoSavedResult.note).not.toContain("reported an error");
  });

  it("reuses a run's saved store across pauses without evicting busy active runs", () => {
    const first = acquireRunSavedToolResultStore("active-busy-0");
    const saved = first.store.save("mcp__test__op", "full-payload")!;
    const concurrentLeases: Array<{ release: (keep: boolean) => void }> = [];
    for (let i = 0; i < 70; i += 1) {
      const lease = acquireRunSavedToolResultStore(`active-concurrent-${i}`);
      lease.store.save("mcp__test__op", `other-${i}`);
      concurrentLeases.push(lease);
    }
    try {
      const second = acquireRunSavedToolResultStore("active-busy-0");
      expect(second.store.get(saved.id)?.text).toBe("full-payload");
      second.release(true);
      first.release(true);

      const resumed = acquireRunSavedToolResultStore("active-busy-0");
      expect(resumed.store.get(saved.id)?.text).toBe("full-payload");
      resumed.release(false);

      const postFinish = acquireRunSavedToolResultStore("active-busy-0");
      expect(postFinish.store.get(saved.id)).toBeUndefined();
      postFinish.release(false);
    } finally {
      first.release(false);
      for (const lease of concurrentLeases) lease.release(false);
    }
  });

  it("ignores an older overlapping attempt's release while a newer attempt owns the run", () => {
    const attempt1 = acquireRunSavedToolResultStore("overlap-run");
    const saved = attempt1.store.save("mcp__test__op", "overlap-payload")!;
    const attempt2 = acquireRunSavedToolResultStore("overlap-run");

    // Older attempt unwinding cleanly must not drop the store while attempt2 still runs.
    attempt1.release(false);
    expect(attempt2.store.get(saved.id)?.text).toBe("overlap-payload");

    attempt2.release(true);
    const resumed = acquireRunSavedToolResultStore("overlap-run");
    expect(resumed.store.get(saved.id)?.text).toBe("overlap-payload");
    resumed.release(false);
  });

  it("expires idle paused stores after 30 minutes and bounds total paused characters", () => {
    const startMs = 1_000_000;
    const ttlLease = acquireRunSavedToolResultStore("paused-ttl", startMs);
    const ttlId = ttlLease.store.save("mcp__test__op", "expires-soon")!.id;
    ttlLease.release(true, startMs);

    const afterTtl = acquireRunSavedToolResultStore("paused-ttl", startMs + 30 * 60_000 + 1);
    expect(afterTtl.store.get(ttlId)).toBeUndefined();
    afterTtl.release(false);

    // 6 paused runs x 3M chars exceeds the 16M process paused-char cap and evicts oldest paused stores.
    const ids: Array<{ runId: string; id: string }> = [];
    const chunk = "a".repeat(1_000_000);
    for (let i = 0; i < 6; i += 1) {
      const runId = `paused-cap-${i}`;
      const lease = acquireRunSavedToolResultStore(runId, startMs);
      let savedId = "";
      for (let k = 0; k < 3; k += 1) savedId = lease.store.save("mcp__test__op", chunk)!.id;
      lease.release(true, startMs + i);
      ids.push({ runId, id: savedId });
    }
    const oldest = acquireRunSavedToolResultStore(ids[0]!.runId, startMs + 10);
    expect(oldest.store.get(ids[0]!.id)).toBeUndefined();
    oldest.release(false);
    for (const item of ids.slice(1)) {
      const check = acquireRunSavedToolResultStore(item.runId, startMs + 10);
      if (item.runId === ids[5]!.runId) expect(check.store.get(item.id)?.text).toBe(chunk);
      check.release(false);
    }
  });
});
