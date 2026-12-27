import type { ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { buildApprovalContinuation } from "../runs/lifecycle/run-effects.js";
import {
  BUILTIN_AGENT_TOOL_NAMES,
  selectBuiltinToolsForRun,
} from "../runs/tools/run-tool-selection.js";
import { toAgentTools } from "../runtime/pi/tools/pi-runtime-tools.js";
import { describeToolActivity } from "../runtime/pi/tools/tool-activity.js";
import { hostFor } from "../runtime/pi/tools/tool-host.fixture.js";
import { agentConnectionTools, FIND_TOOL, USE_TOOL } from "./builtin.tool-definition.js";
import {
  CORE_BUILTIN_TOOL_NAMES,
  deferredToolsNameIndex,
  findTools,
  partitionTools,
} from "./builtin-tool-bridge.js";

const find = async (
  deferred: ConnectorTool[],
  args: Record<string, unknown>,
  reasons?: Record<string, string>,
) => (await findTools({ deferred }, args, reasons)).result;

const ownerChat = selectBuiltinToolsForRun({
  graphicalToolsAllowed: false,
  groupId: null,
  trigger: "user",
  semanticMemoryEnabled: false,
  historyRetrievalEnabled: true,
  messagingChannelRun: false,
  fleetManagement: true,
  followUpFromUser: true,
});

describe("built-in tool bridge", () => {
  it("resumes a remote server approval through the visible connection tool without exposing credentials", () => {
    const request = {
      endpoint: "https://mcp.example.test/events",
      name: "Notes",
      transport: "sse",
      headers: { Authorization: "private-header" },
      secret: "private-token",
    };
    const continuation = buildApprovalContinuation(
      [{ kind: "add_mcp_server", request }],
      JSON.stringify,
      { exposedTools: partitionTools(ownerChat).listed },
    );
    expect(continuation?.split("\n").at(-1)).toBe(
      'connect_app: {"app":"https://mcp.example.test/events","name":"Notes","transport":"sse"}',
    );
  });

  it("lists a pinned tool set within a byte budget on an owner chat run", () => {
    const { listed, deferred } = partitionTools(ownerChat);
    expect(deferred.some((tool) => tool.name === "add_mcp_server")).toBe(false);
    expect(listed.map((tool) => tool.name).sort()).toEqual([
      "ask_user",
      "attach_file",
      "connect_app",
      "find_tool",
      "list_files",
      "message_bot",
      "message_user",
      "read_file",
      "read_history",
      "remember",
      "request_secret",
      "request_takeover",
      "run_subagent",
      "schedule_list",
      "search_history",
      "shell",
      "skill_read",
      "task_catalog",
      "use_tool",
      "web_fetch",
      "web_search",
      "write_file",
    ]);
    // Measure what Pi sends for the listed tools on an owner chat run.
    const definitions = toAgentTools(
      ownerChat,
      hostFor(async () => ({ ok: true })),
    ).map(({ name, description, parameters }) => ({ name, description, parameters }));
    expect(Buffer.byteLength(JSON.stringify(definitions))).toBeLessThanOrEqual(20_000);
    expect(deferred.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "diagnose",
        "render_plot",
        "show_products",
        "create_space",
        "generate_secret",
        "scratchpad_add",
        "schedule_create",
        "update_bot",
        "update_preferences",
        "stop_subagent",
        "message_group",
      ]),
    );
  });

  it("defers cross-owner agent connection tools and pins update_bot only on creation intros", () => {
    const withAgentConnections = partitionTools([...ownerChat, ...agentConnectionTools]);
    for (const name of ["connect_agent", "respond_agent_connection", "message_agent"]) {
      expect(withAgentConnections.listed.some((tool) => tool.name === name)).toBe(false);
      expect(withAgentConnections.deferred.some((tool) => tool.name === name)).toBe(true);
    }
    const created = partitionTools(
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: null,
        trigger: "created",
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
      }),
    );
    expect(created.listed.map((tool) => tool.name).sort()).toEqual(["ask_user", "update_bot"]);
    expect(created.deferred).toEqual([]);
  });

  it("keeps messaging discoverable and tool surfaces identical across bot_message peer intents", async () => {
    const tools = (
      onlyRequester: boolean,
      peerIntent: "request" | "question" | "status" | "result",
    ) =>
      partitionTools(
        selectBuiltinToolsForRun({
          graphicalToolsAllowed: false,
          groupId: null,
          trigger: "bot_message",
          semanticMemoryEnabled: false,
          messagingChannelRun: false,
          onlyRequester,
          peerIntent,
        }),
      );
    const { listed, deferred } = tools(true, "request");
    expect(listed.some((tool) => tool.name === "message_bot")).toBe(false);
    expect(
      (await find(deferred, { names: ["message_bot"] })).tools.map((tool) => tool.name),
    ).toEqual(["message_bot"]);
    expect(listed.some((tool) => tool.name === "message_user")).toBe(true);
    for (const onlyRequester of [true, false]) {
      const baseline = tools(onlyRequester, "request");
      expect(baseline.listed.some((tool) => tool.name === "message_bot")).toBe(!onlyRequester);
      expect(baseline.listed.some((tool) => tool.name === "message_user")).toBe(true);
      for (const intent of ["question", "status", "result"] as const) {
        const next = tools(onlyRequester, intent);
        expect(next.listed).toEqual(baseline.listed);
        expect(deferredToolsNameIndex(next.deferred)).toBe(
          deferredToolsNameIndex(baseline.deferred),
        );
      }
    }
  });

  it("lists the handoff in a group, where it is the only way to start a teammate's turn", () => {
    const { listed } = partitionTools(
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: "group-1",
        trigger: "user",
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
      }),
    );
    expect(listed.map((tool) => tool.name)).toContain("message_group");
  });

  it("reaches the user's computer tools through find_tool instead of listing user_-prefixed names", async () => {
    const { listed, deferred } = partitionTools(
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: null,
        trigger: "user",
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
        userComputer: true,
      }),
    );
    for (const name of ["user_computer_list", "user_computer_shell"]) {
      expect(listed.some((tool) => tool.name === name)).toBe(false);
      expect((await find(deferred, { names: [name] })).tools.map((tool) => tool.name)).toEqual([
        name,
      ]);
    }
  });

  it("names only real built-ins as core", () => {
    for (const name of CORE_BUILTIN_TOOL_NAMES) expect(BUILTIN_AGENT_TOOL_NAMES).toContain(name);
  });

  it("lists every tool when none is deferred", () => {
    const core = ownerChat.filter((tool) => CORE_BUILTIN_TOOL_NAMES.has(tool.name));
    expect(partitionTools(core)).toEqual({ listed: core, deferred: [] });
  });

  it("offers search when paid services are enabled and there are no deferred tools", () => {
    const paidTool = selectBuiltinToolsForRun({
      graphicalToolsAllowed: false,
      groupId: null,
      trigger: "user",
      semanticMemoryEnabled: false,
      messagingChannelRun: false,
      paidServicesEnabled: true,
    }).filter((tool) => tool.name === "service_call");
    expect(partitionTools(paidTool).listed.map((tool) => tool.name)).toEqual([
      "service_call",
      FIND_TOOL,
    ]);
  });

  it("keeps find_tool static and exposes deferred tool names by area in deferredToolsNameIndex", () => {
    const { listed, deferred } = partitionTools(ownerChat);
    const description = listed.find((tool) => tool.name === FIND_TOOL)!.description;
    expect(description).toBe(
      "Find tools, connectable apps, MCP servers, and paid services by name or capability query. Each result's next is the tool to call.",
    );
    const nameIndex = deferredToolsNameIndex(deferred);
    for (const tool of deferred) expect(nameIndex).toContain(tool.name);
    expect(nameIndex).toContain("secrets:\n");
    expect(nameIndex).toMatch(/media:\n {2}[^\n]*\bshow_products\b/);
    expect(nameIndex).not.toContain("inputSchema");
    expect(listed.some((tool) => tool.name === USE_TOOL)).toBe(true);
  });

  it("finds exact names and ranks a query over names, descriptions and parameters", async () => {
    const { deferred } = partitionTools(ownerChat);
    const plot = await find(deferred, { names: ["render_plot", "shell", "nope"] });
    expect(plot.tools.map((tool) => tool.name)).toEqual(["render_plot"]);
    expect(plot.tools[0]!.inputSchema).toEqual(
      deferred.find((tool) => tool.name === "render_plot")!.inputSchema,
    );
    expect(plot.unknown).toEqual(["shell", "nope"]);

    const names = async (query: string) =>
      (await find(deferred, { query })).tools.map((tool) => tool.name);
    expect(await names("products")).toContain("show_products");
    expect(await names("chart")).toContain("render_plot");
    expect((await names("new space"))[0]).toBe("create_space");
    expect((await names("generate password"))[0]).toBe("generate_secret");
    expect((await names("scratchpad add"))[0]).toBe("scratchpad_add");
    expect((await names("scratchpad")).length).toBe(3);
    expect(await find(deferred, { query: "zzzz" })).toMatchObject({
      tools: [],
      hint: expect.any(String),
    });
  });

  it("never finds a tool the bot turned off", async () => {
    const { listed, deferred } = partitionTools(
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: null,
        trigger: "user",
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
        disabledBuiltinTools: ["render_plot"],
      }),
    );
    expect(await find(deferred, { names: ["render_plot"] })).toMatchObject({
      tools: [],
      unknown: ["render_plot"],
    });
    expect(listed.find((tool) => tool.name === FIND_TOOL)!.description).not.toContain(
      "render_plot",
    );
    expect(deferredToolsNameIndex(deferred)).not.toContain("render_plot");
  });

  it("reports unavailable built-in reasons in find_tool without leaking prototype keys", async () => {
    const { deferred } = partitionTools(
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: null,
        trigger: "routine",
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
        disabledBuiltinTools: ["schedule_update"],
      }),
    );
    const reason = "schedule_update is turned off for this bot.";
    const reasons = { schedule_update: reason, render_plot: "stale reason" };

    const onlyUnavailable = await find(deferred, { names: ["schedule_update"] }, reasons);
    expect(onlyUnavailable).toEqual({
      tools: [],
      unavailable: { schedule_update: reason },
    });

    const mixed = await find(
      deferred,
      { names: ["render_plot", "schedule_update", "nope", "toString"] },
      reasons,
    );
    expect(mixed.tools.map((tool) => tool.name)).toEqual(["render_plot"]);
    expect(mixed.unavailable).toEqual({ schedule_update: reason });
    expect(mixed.unknown).toEqual(["nope", "toString"]);
    expect(mixed).not.toHaveProperty("hint");

    const byQuery = await find(deferred, { query: "SCHEDULE_UPDATE" }, reasons);
    expect(byQuery.unavailable).toEqual({ schedule_update: reason });
  });

  it("reads nulls in a money card as left out, never as text or zero", async () => {
    const calls: unknown[] = [];
    const useTool = toAgentTools(
      ownerChat,
      hostFor(async (_name, args) => {
        calls.push(args);
        return { shown: true };
      }),
    ).find((tool) => tool.name === USE_TOOL)!;
    const show = (account: Record<string, unknown>) =>
      useTool.execute("call", {
        name: "show_money",
        arguments: { currency: "USD", card: { type: "balances", accounts: [account] } },
      });
    await show({ name: "Everyday", type: null, amount: 5 });
    expect(calls).toEqual([
      { currency: "USD", card: { type: "balances", accounts: [{ name: "Everyday", amount: 5 }] } },
    ]);
    await expect(show({ name: "Everyday", amount: null })).rejects.toThrow("amount");
    expect(calls).toHaveLength(1);
  });

  it("shows the real tool as activity", () => {
    expect(
      describeToolActivity(USE_TOOL, { name: "create_space", arguments: { name: "Finance" } }),
    ).toBe("Creating space: Finance");
  });
});

describe("bridge tool definitions", () => {
  it("keeps find_tool static and renders deferred names by area in deferredToolsNameIndex", () => {
    const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object" } });
    const { listed, deferred } = partitionTools([
      tool("shell"),
      tool("list_secrets"),
      tool("render_plot"),
    ]);
    expect(deferredToolsNameIndex(deferred)).toBe(
      "media:\n  render_plot\nsecrets:\n  list_secrets",
    );
    expect(listed.slice(1)).toEqual([
      {
        name: "find_tool",
        description:
          "Find tools, connectable apps, MCP servers, and paid services by name or capability query. Each result's next is the tool to call.",
        inputSchema: {
          type: "object",
          properties: {
            names: { type: "array", items: { type: "string" }, maxItems: 5 },
            query: { type: "string", maxLength: 200, description: "Words describing the task" },
          },
        },
        readOnly: true,
      },
      {
        name: "use_tool",
        description: "Run a tool loaded by find_tool. Reload it each turn, even if used before.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string" },
            arguments: { type: "object", description: "Arguments matching its parameters" },
          },
          required: ["name", "arguments"],
        },
      },
    ]);
  });
});

it("keeps Mac tools out of other chats and defers their schemas on Mac", () => {
  const options = {
    trigger: "user",
    groupId: null,
    graphicalToolsAllowed: false,
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
  };
  const eligible = partitionTools(selectBuiltinToolsForRun({ ...options, macApps: true }));
  for (const followUpFromUser of [true, false]) {
    const queued = selectBuiltinToolsForRun({
      ...options,
      trigger: "follow_up",
      followUpFromUser,
      macApps: true,
    });
    expect(queued.some((tool) => tool.name === "search_notes")).toBe(followUpFromUser);
  }
  const names = eligible.deferred
    .filter((t) => !ownerChat.some((other) => other.name === t.name))
    .map((t) => t.name);
  expect(names).toEqual(
    expect.arrayContaining([
      "search_notes",
      "read_mac_messages",
      "search_contacts",
      "draft_mac_mail",
      "get_current_location",
    ]),
  );
  for (const groupId of [null, "group"]) {
    const tools = selectBuiltinToolsForRun({ ...options, groupId, macApps: Boolean(groupId) });
    expect(tools.some((t) => names.includes(t.name))).toBe(false);
  }
});
