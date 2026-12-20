import type { ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { buildApprovalContinuation } from "../runs/lifecycle/run-effects.js";
import {
  BUILTIN_AGENT_TOOL_NAMES,
  selectBuiltinToolsForRun,
} from "../runs/tools/run-tool-selection.js";
import { describeToolActivity } from "../runtime/pi/tools/tool-activity.js";
import { FIND_TOOL, USE_TOOL } from "./builtin.tool-definition.js";
import { CORE_BUILTIN_TOOL_NAMES, findTools, partitionTools } from "./builtin-tool-bridge.js";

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

const definitionBytes = (tools: typeof ownerChat) =>
  Buffer.byteLength(
    JSON.stringify(
      tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    ),
  );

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
      "handoff_to_bot",
      "list_files",
      "message_bot",
      "message_user",
      "read_file",
      "remember",
      "request_secret",
      "request_takeover",
      "run_subagent",
      "shell",
      "skill_read",
      "stop_subagent",
      "update_bot",
      "use_tool",
      "web_fetch",
      "web_search",
      "write_file",
    ]);
    // request_secret carries the card and contact kinds; update_bot carries instructions paging;
    // the history tools point at files from earlier messages; a watch says it takes no other timing;
    // read_file takes a line range; ask_user carries the content being decided about, and says
    // the person can still type their own answer;
    // search_history lists earlier tool work by kind without a keyword; message_bot is the
    // most used deferred tool, and a lookup before each message cost a step; schedule_create says
    // whether a routine runs in its chat, and takes the events (webhook, Git, chat, email) a
    // routine can start on, saying a Git event needs no connected app, and the words that limit
    // those events; schedule_list reaches a
    // managed bot's routines; update_bot carries the settings its owner can change and says
    // another bot's are read with list_fleet;
    // update_preferences includes the chat model picker and reply streaming; remember takes a
    // list of operations so one call can make room and add, each with the fields its action needs
    // and an optional end, and edits
    // the Space's shared memory too, and says what stays out of memory and how to make room
    // without abbreviating; shell says to open the bot's screen when a graphical program
    // finds no display; schedule_create takes an end date for a repeat or watch, so a limited
    // stretch is one routine; find_tool also finds apps, paid services and approval rule
    // suggestions; attach_file says to read a file the bot did not make before sending it; with
    // create_child_routine offered, schedule_create says a job in a teammate's area goes on that
    // teammate; find_tool's name index lists show_products; a watch can wait for a product page's
    // restock; handoff_to_bot is listed for a bot that can work in a group, where it is the only
    // way to start a teammate's turn. Web search describes publication dates, and stop_subagent
    // sits beside run_subagent so a cancellation needs no lookup.
    // Preferences, schedules, history, meeting transcripts and email are found with find_tool;
    // schedule_create alone was ~16 KB on every model step.
    expect(definitionBytes(listed)).toBeLessThanOrEqual(19_800);
    expect(deferred.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "schedule_create",
        "update_preferences",
        "render_plot",
        "show_products",
        "create_space",
        "generate_secret",
        "scratchpad_add",
      ]),
    );
  });

  it("keeps messaging discoverable when the only teammate gets the answer automatically", async () => {
    const tools = (onlyRequester: boolean, peerIntent: "request" | "status") =>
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
    for (const name of ["message_bot", "message_user"]) {
      expect(listed.some((tool) => tool.name === name)).toBe(false);
      expect((await find(deferred, { names: [name] })).tools.map((tool) => tool.name)).toEqual([
        name,
      ]);
      for (const other of [tools(false, "request"), tools(true, "status")]) {
        expect(other.listed.some((tool) => tool.name === name)).toBe(true);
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
    expect(listed.map((tool) => tool.name)).toContain("handoff_to_bot");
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

  it("names deferred tools by area in find_tool, without schemas", () => {
    const { listed, deferred } = partitionTools(ownerChat);
    const description = listed.find((tool) => tool.name === FIND_TOOL)!.description;
    for (const tool of deferred) expect(description).toContain(tool.name);
    expect(description).toContain("secrets:\n");
    expect(description).toMatch(/media:\n {2}[^\n]*\bshow_products\b/);
    expect(description).not.toContain("inputSchema");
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
  });

  it("reports unavailable built-in reasons in find_tool without leaking prototype keys", async () => {
    const { deferred } = partitionTools(
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: null,
        trigger: "routine",
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
      }),
    );
    const reason = "schedule_update is not available in routine runs.";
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

  it("shows the real tool as activity", () => {
    expect(
      describeToolActivity(USE_TOOL, { name: "create_space", arguments: { name: "Finance" } }),
    ).toBe("Creating space: Finance");
  });
});

describe("bridge tool definitions", () => {
  it("renders find_tool with the deferred names by area, and use_tool", () => {
    const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object" } });
    const { listed } = partitionTools([tool("shell"), tool("list_secrets"), tool("render_plot")]);
    expect(listed.slice(1)).toEqual([
      {
        name: "find_tool",
        description:
          "Find tools, apps and paid services by name or query. Each result's next is the tool to call.\nmedia:\n  render_plot\nsecrets:\n  list_secrets",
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
