import type { Model } from "@earendil-works/pi-ai";
import type { AgentRunRequest, ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { internalAgentToolResult } from "../../../approvals/approval-effect.js";
import { toolResultFingerprint } from "../../../runs/turn/tool-loop.js";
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
  it.each([
    "read_note",
    "read_mac_mail",
    "read_mac_messages",
    "read_phone_call",
    "collections",
    "service_call",
    "paid_request",
    "scratchpad_list",
    "task_catalog",
    "list_files",
    "list_reminders",
  ])("pages through a long %s without running it again", async (name) => {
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
    const listed = tools.find((tool) => tool.name === name);
    const result = listed
      ? await listed.execute("original", {})
      : await tools
          .find((tool) => tool.name === "use_tool")!
          .execute("original", { name, arguments: {} });
    const id = /read_tool_result, id "([^"]+)"/.exec(firstText(result.content))?.[1];
    expect(id).toBeDefined();
    const page = await tools
      .find((tool) => tool.name === READ_TOOL_RESULT)!
      .execute("read", { id, offset: 14_950 });
    expect(JSON.parse(firstText(page.content)).text).toContain("final paragraph");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("counts an unchanged long result as the same answer, and an omitted change as a new one", async () => {
    const comment = (middle: string) =>
      `${"Before. ".repeat(1_000)}${middle}${" After.".repeat(1_000)}`;
    const answers = [comment("Not sent."), comment("Not sent."), comment("Sent.")];
    const host = hostFor(async () => ({ text: answers.shift() }));
    const tool = toAgentTools([connector], host).find(({ name }) => name === connector.name)!;
    const first = await tool.execute("first", {});
    const unchanged = await tool.execute("second", {});
    const changed = await tool.execute("third", {});
    expect(firstText(first.content)).toContain(READ_TOOL_RESULT);
    expect(firstText(changed.content)).not.toContain("Sent.");
    expect(toolResultFingerprint(unchanged)).toBe(toolResultFingerprint(first));
    expect(toolResultFingerprint(changed)).not.toBe(toolResultFingerprint(first));
  });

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

  it("reads the parts of a long page and its comments that the first read left out", async () => {
    const rows = Array.from({ length: 500 }, (_, index) => `<Text>Row ${index} of the plan</Text>`);
    const comment = `${"Reword this. ".repeat(150)}Use Monday here. ${"Thanks. ".repeat(150)}`;
    const savePage = { name: "save_page", description: "Save a page", inputSchema: {} };
    const host = hostFor(async () => ({
      pageId: "page-1",
      source: rows.join("\n"),
      openComments: [{ section: "Launch", text: comment, byOwner: false }],
    }));
    const tools = toAgentTools([savePage], host);
    const result = await tools
      .find((tool) => tool.name === "use_tool")!
      .execute("original", { name: savePage.name, arguments: { pageId: "page-1" } });
    const preview = firstText(result.content);
    expect(preview).not.toContain("Row 250 of");
    expect(preview).not.toContain("Use Monday here.");

    const id = /read_tool_result, id "([^"]+)"/.exec(preview)?.[1];
    expect(id).toBeDefined();
    const read = tools.find((tool) => tool.name === READ_TOOL_RESULT)!;
    let text = "";
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      const page = await read.execute(`read-${offset}`, { id, offset });
      const part = JSON.parse(firstText(page.content));
      text += part.text;
      offset = part.nextOffset;
    }
    expect(JSON.parse(text)).toMatchObject({
      source: rows.join("\n"),
      openComments: [{ text: comment }],
    });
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
