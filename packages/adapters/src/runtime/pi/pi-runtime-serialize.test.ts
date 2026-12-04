import type { Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { selectBuiltinToolsForRun } from "../../runs/tools/run-tool-selection.js";
import { createRuntimeModels } from "./pi-runtime-models.js";
import {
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

  it("saves oversized MCP results locally and explains Rakazo shortened them", () => {
    const store = createSavedToolResultStore();
    const payload = {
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
      payload,
      "retrieval",
      "mcp__crm__search_rows",
      { query: "all" },
      undefined,
      store,
    );
    expect(retrievalText.length).toBeLessThanOrEqual(12_000);
    const decoded = JSON.parse(retrievalText) as Record<string, unknown>;
    expect(decoded).toMatchObject({
      contextTruncated: true,
      shortenedBy: "rakazo",
      toolResultId: "tr-1",
      totalChars: JSON.stringify(payload).length,
    });
    expect(String(decoded.omittedNote)).toContain("Tool result truncated by Rakazo");
    expect(String(decoded.omittedNote)).toContain("read_tool_result");
    expect(store.get("tr-1")?.text).toBe(JSON.stringify(payload));

    const currentText = serializeToolResult(
      payload,
      "current",
      "mcp__crm__search_rows",
      { query: "all" },
      undefined,
      store,
    );
    expect(currentText.length).toBeLessThanOrEqual(12_000);
    expect(currentText).toContain("Tool result truncated by Rakazo");
    expect(currentText).toContain('"tr-2"');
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
    expect(truncated).toContain("Tool result truncated by Rakazo");
    expect(truncated).toContain('"tr-1"');
  });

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
    const agentTools = toAgentTools([...builtins, mcpTool], {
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
    });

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
      shortenedBy: string;
      toolResultId: string;
    };
    expect(firstJson.contextTruncated).toBe(true);
    expect(firstJson.shortenedBy).toBe("rakazo");
    expect(firstJson.toolResultId).toBe("tr-1");
    expect(executeTool).toHaveBeenCalledTimes(1);

    let offset: number | undefined = 0;
    let reconstructed = "";
    let chunks = 0;
    while (offset !== undefined) {
      const pageResult = await useTool!.execute(
        `call-read-${chunks}`,
        { name: "read_tool_result", arguments: { id: "tr-1", offset } },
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
    expect(JSON.parse(reconstructed)).toEqual(rawMcpResult);
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  it("evicts oldest saved entries under bounds and reports missing id or invalid offset cleanly", () => {
    const store = createSavedToolResultStore();
    for (let i = 0; i < 18; i += 1) {
      store.save("mcp__test__op", `entry-${i}`);
    }
    expect(store.get("tr-1")).toBeUndefined();
    expect(store.get("tr-2")).toBeUndefined();
    expect(store.get("tr-3")?.text).toBe("entry-2");
    expect(store.get("tr-18")?.text).toBe("entry-17");

    expect(readSavedToolResult(store, { id: "tr-1" })).toMatchObject({
      error: expect.stringContaining("not saved"),
    });
    expect(readSavedToolResult(store, { id: "tr-18", offset: 99 })).toMatchObject({
      error: expect.stringContaining("past the end"),
    });
  });
});
