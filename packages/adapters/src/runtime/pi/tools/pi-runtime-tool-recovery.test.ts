import {
  recoverySource,
  ToolImageRecovery,
  ToolResultRecovery,
} from "../../context/tool-result-recovery.js";
import {
  serializeTurnCheckpoint,
  restoreTurnCheckpoint,
} from "../../../runs/turn/turn-checkpoint.js";
import type { Model } from "@earendil-works/pi-ai";
import type { AgentRunRequest, ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { internalAgentToolResult } from "../../../approvals/approval-effect.js";
import { selectContext, shortenToolResultText } from "../../context/context-selection.js";
import { READ_TOOL_RESULT } from "../../context/tool-result-recovery.tool-definition.js";
import { TOOL_RESULT_TEXT_LIMIT } from "../pi-runtime-limits.js";
import type { ToolHost } from "./pi-runtime-tools.js";
import { toAgentTools } from "./pi-runtime-tools.js";

const connector: ConnectorTool = {
  name: "get_comments",
  description: "Get comments",
  inputSchema: { type: "object", properties: {} },
  route: { connectorId: "example", toolName: "get_comments" },
};

function hostFor(executeTool: AgentRunRequest["executeTool"]): ToolHost {
  const config = { provider: "test", id: "test" };
  const model = {} as Model<"openai-completions">;
  const models = {} as ToolHost["models"];
  return {
    request: {
      runId: "same-run",
      botId: "test-bot",
      threadId: "test-thread",
      model: config,
      prompt: "Read the comment.",
      instructions: "",
      history: [],
      tools: [connector],
      executeTool,
      secrets: ['fake-"known-secret"'],
    },
    activeModel: { config, model, models, apiKey: undefined },
    models,
    model,
    apiKey: undefined,
    queue: {
      push: () => {},
      fail: () => {},
      close: () => {},
      async *iterate() {},
    },
    toolCallBudget: { count: 0, exceeded: false, limit: 0, inFlight: 0 },
    toolCallSeq: { value: 0 },
    providerToolCallIds: new Map(),
    abortTurn: () => {},
    signal: new AbortController().signal,
    pausePending: false,
    pendingShells: [],
  };
}

function firstText(content: unknown): string {
  const part = Array.isArray(content) ? content[0] : undefined;
  if (part?.type !== "text" || typeof part.text !== "string")
    throw new Error("Expected a text result");
  return part.text;
}

describe("recovering shortened connector results", () => {
  it.each(["read_note", "read_mac_mail", "read_mac_messages"])(
    "pages through a long %s without a second device read",
    async (name) => {
      const text = `${"a".repeat(15_000)}final paragraph`;
      const data =
        name === "read_mac_messages"
          ? { messages: text.match(/.{1,3000}/g)!.map((part) => ({ text: part })) }
          : { text };
      const execute = vi.fn(async () => ({ untrusted: true, data }));
      const host = hostFor(execute);
      host.request.tools = [
        { name, description: "Read", inputSchema: { type: "object", properties: {} } },
      ];
      const tools = toAgentTools(host.request.tools, host);
      const result = await tools
        .find((tool) => tool.name === "use_tool")!
        .execute("original", { name, arguments: {} });
      const id = /read_tool_result, id "([^"]+)"/.exec(firstText(result.content))?.[1];
      expect(id).toBeDefined();
      const page = await tools
        .find((tool) => tool.name === READ_TOOL_RESULT)!
        .execute("read", { id, offset: 14_950 });
      expect(JSON.parse(firstText(page.content)).text).toContain("final paragraph");
      expect(execute).toHaveBeenCalledTimes(1);
    },
  );

  it("retains formatted connector text removed by the aggregate display limit", async () => {
    const first = "Start of the comment. ".repeat(700);
    const second = "The invoice was already sent.";
    const executeTool = vi.fn(async () =>
      internalAgentToolResult({
        kind: "agent_tool_result",
        details: { ok: true },
        content: [
          { type: "text", text: first },
          { type: "text", text: second },
        ],
      }),
    );
    const tools = toAgentTools([connector], hostFor(executeTool));
    const result = await tools
      .find((tool) => tool.name === connector.name)!
      .execute("original", {});
    const id = /read_tool_result, id "([^"]+)"/.exec(firstText(result.content))?.[1];
    expect(id).toBeDefined();
    expect(JSON.stringify(result.content)).not.toContain(second);

    const read = tools.find((tool) => tool.name === READ_TOOL_RESULT)!;
    const page = await read.execute("read", { id, offset: first.length + 1 });
    expect(JSON.parse(firstText(page.content)).text).toBe(second);
  });

  it("keeps routing fields when only the soft display limit is exceeded", async () => {
    const tickets = Array.from({ length: 800 }, (_, index) => ({ id: `fixture-ticket-${index}` }));
    const output = { tickets, nextCursor: "fixture-next-page" };
    const host = hostFor(async () => output);
    host.request.contextStrategy = "current";
    const tools = toAgentTools([connector], host);
    const result = await tools
      .find((tool) => tool.name === connector.name)!
      .execute("original", {});
    const preview = firstText(result.content);
    expect(preview.length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT + 1);
    expect(preview).toContain("read_tool_result");
    expect(preview).toContain('"id":"fixture-ticket-200"');
  });

  it.each([
    ["the display limit", 1_300],
    ["the model context budget", 350],
  ])("recovers a comment shortened by %s after one connector call", async (_boundary, count) => {
    const evidence = "The invoice was already sent.";
    const output = {
      content: [],
      structuredContent: {
        comments: [
          {
            id: "comment-test",
            body: `${"Earlier text 🧪\n".repeat(count)}${evidence} fake-"known-secret" ${"Later text. ".repeat(count)}`,
          },
        ],
      },
    };
    const executeTool = vi.fn(async () => output);
    const host = hostFor(executeTool);
    const tools = toAgentTools([connector], host);
    const read = tools.find((tool) => tool.name === READ_TOOL_RESULT)!;
    const result = await tools
      .find((tool) => tool.name === connector.name)!
      .execute("original", {});
    const preview =
      count > 1_000
        ? firstText(result.content)
        : firstText(
            selectContext(
              [
                { role: "user", content: "Read the comment." },
                {
                  role: "assistant",
                  content: [
                    { type: "toolCall", id: "original", name: connector.name, arguments: {} },
                  ],
                },
                {
                  role: "toolResult",
                  toolCallId: "original",
                  toolName: connector.name,
                  content: result.content,
                },
              ],
              {
                budget: { contextWindow: 1_600, outputReserve: 500, systemPrompt: "", tools: [] },
                strategy: "retrieval",
                toolResultRecoveryNotice: host.toolResultRecovery?.notice,
              },
            ).messages.at(-1)?.content,
          );
    expect(preview).not.toContain(evidence);
    const id = /read_tool_result, id "([^"]+)"/.exec(preview)?.[1];
    expect(id).toBeDefined();

    let offset: number | undefined = 0;
    let restored = "";
    for (let pageCount = 0; offset !== undefined && pageCount < 30; pageCount++) {
      const page = firstText((await read.execute(`read-${pageCount}`, { id, offset })).content);
      expect(Buffer.byteLength(page, "utf8")).toBeLessThanOrEqual(4_096);
      const delivered =
        pageCount === 0 ? shortenToolResultText(page, 256, { name: read.name }) : page;
      const parsed = JSON.parse(delivered);
      expect(parsed.untrusted).toBe(true);
      expect(parsed.offset).toBe(offset);
      expect(parsed.text.length).toBeGreaterThan(0);
      restored += parsed.text;
      offset = parsed.nextOffset;
    }
    expect(restored).toBe(JSON.stringify(output).replace('fake-\\"known-secret\\"', "[redacted]"));
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  it("rejects a result ID from another attempt of the same run", async () => {
    const executeTool = vi.fn(async () => ({ body: "A long comment. ".repeat(2_000) }));
    const source = toAgentTools([connector], hostFor(executeTool));
    const initial = await source
      .find((tool) => tool.name === connector.name)!
      .execute("original", {});
    const id = /read_tool_result, id "([^"]+)"/.exec(firstText(initial.content))?.[1];
    expect(id).toBeDefined();

    const resumed = toAgentTools([connector], hostFor(executeTool));
    const reader = resumed.find((tool) => tool.name === READ_TOOL_RESULT)!;
    const result = await reader.execute("read", { id });
    expect(JSON.parse(firstText(result.content))).toHaveProperty("error");
  });

  it("redacts dotted credential keys in recovered evidence", async () => {
    const body = "A long comment. ".repeat(2_000);
    const executeTool = vi.fn(async () => ({ body, "api.key": "fixture-value" }));
    const tools = toAgentTools([connector], hostFor(executeTool));
    const result = await tools
      .find((tool) => tool.name === connector.name)!
      .execute("original", {});
    const id = /read_tool_result, id "([^"]+)"/.exec(firstText(result.content))?.[1];
    expect(id).toBeDefined();

    const reader = tools.find((tool) => tool.name === READ_TOOL_RESULT)!;
    const page = await reader.execute("read", { id, offset: JSON.stringify({ body }).length });
    expect(JSON.parse(firstText(page.content)).text).toContain('"api.key":"[redacted]"');
  });
});


describe("quota checkpoint tool recovery", () => {
  it("recovers omitted evidence through a newly registered reader without repeating the connector", async () => {
    const evidence = "Unique evidence retained across quota suspension.";
    const prefix = "Earlier independent observations. ".repeat(1000);
    const body = prefix + evidence + "Later observations. ".repeat(1000);
    const executeTool = vi.fn(async () => ({ body }));

    const initialHost = hostFor(executeTool);
    const initialTools = toAgentTools([connector], initialHost);
    const result = await initialTools
      .find((tool) => tool.name === connector.name)!
      .execute("original", {});

    const preview = firstText(result.content);
    const id = /read_tool_result, id "([^"]+)"/.exec(preview)?.[1];

    expect(id).toBeDefined();
    expect(preview).not.toContain(evidence);
    expect(executeTool).toHaveBeenCalledTimes(1);

    const serialized = serializeTurnCheckpoint({
      version: 1,
      provider: "test",
      model: "test",
      systemPrompt: "Recover evidence.",
      pendingToolCallId: "",
      quotaWait: true,
      messages: [
        {
          role: "toolResult",
          toolCallId: "original",
          toolName: connector.name,
          content: result.content,
          isError: false,
          timestamp: 1,
        },
      ],
      toolResultRecovery: initialHost.toolResultRecovery!.snapshot(),
    });

    const restored = restoreTurnCheckpoint(serialized, {
      provider: "test",
      id: "test",
    });

    // Register the tools before restoring the store, as the runtime does.
    const resumedHost = hostFor(executeTool);
    const resumedTools = toAgentTools([connector], resumedHost);

    resumedHost.toolResultRecovery = new ToolResultRecovery(
      [],
      restored.toolResultRecovery,
      new Set([recoverySource(connector)]),
    );

    const reader = resumedTools.find((tool) => tool.name === READ_TOOL_RESULT)!;
    const page = await reader.execute("recover", {
      id,
      offset: JSON.stringify({ body }).indexOf(evidence),
    });

    expect(JSON.parse(firstText(page.content)).text).toContain(evidence);
    expect(executeTool).toHaveBeenCalledTimes(1);

    // A replacement connection must not inherit the previous result.
    resumedHost.toolResultRecovery = new ToolResultRecovery(
      [],
      restored.toolResultRecovery,
      new Set(),
    );

    const denied = await reader.execute("recover-denied", { id });
    expect(JSON.parse(firstText(denied.content))).toHaveProperty("error");
    expect(executeTool).toHaveBeenCalledTimes(1);
  });
});


describe("visual evidence recovery across quota suspension", () => {
  const image = {
    type: "image" as const,
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  };

  it("discovers and retrieves an original image after its entire result leaves context", async () => {
    const executeTool = vi.fn(async () => ({
      content: [image],
    }));

    const initialHost = hostFor(executeTool);
    const initialTools = toAgentTools([connector], initialHost);

    const result = await initialTools
      .find((tool) => tool.name === connector.name)!
      .execute("original", {});

    expect(result.content).toContainEqual(image);

    const snapshot = initialHost.toolResultRecovery!.images.snapshot();
    expect(snapshot.entries).toHaveLength(1);
    const id = snapshot.entries[0]!.id;

    const serialized = serializeTurnCheckpoint({
      version: 1,
      provider: "test",
      model: "test",
      systemPrompt: "Recover visual evidence.",
      pendingToolCallId: "",
      quotaWait: true,
      messages: [],
      toolImageRecovery: snapshot,
    });

    const restored = restoreTurnCheckpoint(serialized, {
      provider: "test",
      id: "test",
    });

    const resumedHost = hostFor(executeTool);
    const resumedTools = toAgentTools([connector], resumedHost);

    resumedHost.toolResultRecovery!.images = new ToolImageRecovery(
      restored.toolImageRecovery,
      new Set([recoverySource(connector)]),
    );

    const reader = resumedTools.find(
      (tool) => tool.name === READ_TOOL_RESULT,
    )!;

    const catalog = await reader.execute("catalog", {
      listImages: true,
    });

    expect(JSON.parse(firstText(catalog.content))).toMatchObject({
      total: 1,
      images: [{ id, mimeType: "image/png" }],
    });

    const recovered = await reader.execute("recover-image", {
      id,
      image: true,
    });

    expect(recovered.content).toContainEqual(image);
    expect(executeTool).toHaveBeenCalledTimes(1);

    resumedHost.toolResultRecovery!.images = new ToolImageRecovery(
      restored.toolImageRecovery,
      new Set(),
    );

    const denied = await reader.execute("denied-image", {
      id,
      image: true,
    });

    expect(JSON.parse(firstText(denied.content))).toHaveProperty("error");
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  it("does not persist the visual archive in an ordinary checkpoint", () => {
    const recovery = new ToolImageRecovery();
    expect(recovery.retain(image, recoverySource(connector))).toBeDefined();

    const serialized = serializeTurnCheckpoint({
      version: 1,
      provider: "test",
      model: "test",
      systemPrompt: "",
      pendingToolCallId: "",
      messages: [],
      toolImageRecovery: recovery.snapshot(),
    });

    expect(JSON.parse(serialized)).not.toHaveProperty("toolImageRecovery");
    expect(serialized).not.toContain(image.data);
  });
});
