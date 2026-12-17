import { BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { canEmitBotEvent } from "../../routines/bot-events.js";
import { routineTimerNonce } from "../../routines/routine-coalescing.js";
import { agentConnectionTools } from "../../tools/builtin.tool-definition.js";
import {
  BUILTIN_AGENT_TOOL_NAMES,
  COMPUTER_TOOL_NAMES,
  devSandboxAvailability,
  disabledToolsForTurn,
  selectBuiltinToolsForRun,
  unavailableBuiltinToolReasons,
} from "./run-tool-selection.js";

const none: { name: string }[] = [];
const knownBuiltins = new Set([
  ...BUILTIN_AGENT_TOOL_NAMES,
  ...agentConnectionTools.map((tool) => tool.name),
]);

describe("devSandboxAvailability", () => {
  it("distinguishes missing connections from lookup failures and account overrides", async () => {
    const check = (
      resolveDevSandboxConnection: Parameters<
        typeof devSandboxAvailability
      >[0]["resolveDevSandboxConnection"],
    ) => devSandboxAvailability({ resolveDevSandboxConnection }, "user", "docker");
    expect(await check(async () => null)).toEqual({ available: false, missingProvider: "docker" });
    expect(
      await check(async () => {
        throw new Error("lookup failed");
      }),
    ).toEqual({
      available: false,
      missingProvider: undefined,
    });
    expect(
      await check(async () => ({ kind: "boat", ownConnection: true, connectionUserId: "user" })),
    ).toEqual({
      available: true,
      missingProvider: undefined,
    });
  });
});

describe("unavailableBuiltinToolReasons", () => {
  it("explains a group thread's missing message_bot and points to handoff_to_bot", () => {
    const reasons = unavailableBuiltinToolReasons({ groupId: "g", trigger: "user" }, [
      { name: "handoff_to_bot" },
    ]);

    expect(reasons.message_bot).toBe(
      "message_bot is not available in group threads. Use handoff_to_bot with the group_id and the member's bot_id instead.",
    );
  });

  it("does not point to handoff_to_bot when the run was not offered it", () => {
    const reasons = unavailableBuiltinToolReasons({ groupId: "g", trigger: "user" }, none);

    expect(reasons.message_bot).toBe("message_bot is not available in group threads.");
  });

  it("explains a creation intro's missing tools and keeps ask_user and update_bot out of it", () => {
    const reasons = unavailableBuiltinToolReasons({ groupId: null, trigger: "created" }, none);

    expect(reasons.message_user).toBe(
      "message_user is not available until the user says what this bot is for. Use ask_user.",
    );
    expect(reasons).not.toHaveProperty("ask_user");
    expect(reasons).not.toHaveProperty("update_bot");
  });

  it("explains a background run's dropped messaging and media tools", () => {
    const reasons = unavailableBuiltinToolReasons({ groupId: null, trigger: "tickets" }, [
      { name: "ticket_comment" },
    ]);

    expect(reasons.message_bot).toBe(
      "message_bot is not available in a background run. Report through ticket_comment instead.",
    );
    expect(reasons.message_agent).toBe(
      "message_agent is not available in a background run. Report through ticket_comment instead.",
    );
    expect(reasons.generate_image).toBe(
      "generate_image is not available in a background run. Report through ticket_comment instead.",
    );
  });

  it("does not point to ticket_comment when the background run was not offered it", () => {
    const reasons = unavailableBuiltinToolReasons(
      { groupId: null, trigger: "tickets", disabledBuiltinTools: ["ticket_comment"] },
      none,
    );

    expect(reasons.message_bot).toBe("message_bot is not available in a background run.");
    expect(reasons.message_agent).toBe("message_agent is not available in a background run.");
    expect(reasons.ticket_comment).toBe("ticket_comment is turned off for this bot.");
  });

  it("explains routine-hidden schedule_update without masking disabled or offered tools", () => {
    const routineReasons = unavailableBuiltinToolReasons(
      { groupId: null, trigger: "routine" },
      none,
    );

    expect(routineReasons.schedule_update).toBe(
      "schedule_update is not available in routine runs.",
    );
    expect(routineReasons).not.toHaveProperty("schedule_create");
    expect(routineReasons).not.toHaveProperty("schedule_list");
    expect(routineReasons).not.toHaveProperty("schedule_cancel");

    const disabledInRoutine = unavailableBuiltinToolReasons(
      { groupId: null, trigger: "routine", disabledBuiltinTools: ["schedule_update"] },
      none,
    );
    expect(disabledInRoutine.schedule_update).toBe("schedule_update is turned off for this bot.");

    const offeredInRoutine = unavailableBuiltinToolReasons({ groupId: null, trigger: "routine" }, [
      { name: "schedule_update" },
    ]);
    expect(offeredInRoutine).not.toHaveProperty("schedule_update");
  });

  it("explains a tool the bot turned off", () => {
    const reasons = unavailableBuiltinToolReasons(
      { groupId: null, trigger: "user", disabledBuiltinTools: ["message_user"] },
      none,
    );

    expect(reasons.message_user).toBe("message_user is turned off for this bot.");
  });

  it("gives a creation intro's disabled tool the creation reason first", () => {
    const reasons = unavailableBuiltinToolReasons(
      { groupId: null, trigger: "created", disabledBuiltinTools: ["message_user"] },
      none,
    );

    expect(reasons.message_user).toBe(
      "message_user is not available until the user says what this bot is for. Use ask_user.",
    );
  });

  it("explains computer tools when no computer is configured while respecting higher-priority reasons", () => {
    const reasons = unavailableBuiltinToolReasons(
      {
        groupId: null,
        trigger: "user",
        disabledBuiltinTools: ["read_file"],
        computerAvailable: false,
      },
      none,
    );

    expect(reasons.shell).toBe(
      "shell is not available because no computer is configured for this bot.",
    );
    expect(reasons.attach_file).toBe(
      "attach_file is not available because no computer is configured for this bot.",
    );
    expect(reasons.read_file).toBe("read_file is turned off for this bot.");
    expect(reasons).not.toHaveProperty("web_search");
  });

  it("explains a missing sandbox connection only when confirmed and preserves bot settings", () => {
    const options = { groupId: null, trigger: "user", sandboxProviderWithoutConnection: "docker" };
    const reason = unavailableBuiltinToolReasons(options, none).sandbox;
    expect(reason).toContain("docker");
    expect(reason).toContain("Boat");
    expect(reason).not.toContain("fake");
    expect(unavailableBuiltinToolReasons(options, [{ name: "sandbox" }])).not.toHaveProperty(
      "sandbox",
    );
    expect(
      unavailableBuiltinToolReasons({ ...options, disabledBuiltinTools: ["sandbox"] }, none)
        .sandbox,
    ).toContain("turned off");
    expect(
      unavailableBuiltinToolReasons({ groupId: null, trigger: "user" }, none),
    ).not.toHaveProperty("sandbox");
  });

  it("gives no reason to a tool that was offered", () => {
    const reasons = unavailableBuiltinToolReasons(
      { groupId: "g", trigger: "tickets", disabledBuiltinTools: ["message_user"] },
      [{ name: "message_bot" }, { name: "message_user" }],
    );

    expect(reasons).not.toHaveProperty("message_bot");
    expect(reasons).not.toHaveProperty("message_user");
  });

  it("gives no reason to a name that is not a built-in", () => {
    const reasons = unavailableBuiltinToolReasons(
      { groupId: "g", trigger: "tickets", disabledBuiltinTools: ["not_a_tool"] },
      none,
    );

    expect(reasons).not.toHaveProperty("not_a_tool");
    for (const name of Object.keys(reasons)) expect(knownBuiltins.has(name)).toBe(true);
  });
});

describe("selectBuiltinToolsForRun", () => {
  it("keeps routine prompts and shared notes out of split webhooks without changing ordinary turns", () => {
    const saved = ["remember"];
    const offered = (split: boolean) =>
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        pageBrowserAllowed: false,
        groupId: null,
        trigger: "webhook",
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
        disabledBuiltinTools: [...disabledToolsForTurn(saved, split)],
      }).map((tool) => tool.name);
    const sharedTools = [
      "task_catalog",
      "schedule_list",
      "scratchpad_list",
      "scratchpad_add",
      "scratchpad_update",
      "scratchpad_complete",
      "scratchpad_remove",
    ];
    const isolated = offered(true);
    for (const name of sharedTools) expect(isolated).not.toContain(name);
    expect(offered(false)).toEqual(expect.arrayContaining(sharedTools));
    expect(isolated).not.toContain("remember");
    expect(saved).toEqual(["remember"]);
  });

  const shellFor = (graphicalToolsAllowed: boolean, pageBrowserAllowed: boolean) =>
    selectBuiltinToolsForRun({
      graphicalToolsAllowed,
      pageBrowserAllowed,
      groupId: null,
      trigger: "user",
      semanticMemoryEnabled: false,
      messagingChannelRun: false,
    }).find((tool) => tool.name === "shell")?.description;

  it("points the shell at a screen tool the run was offered", () => {
    expect(shellFor(true, true)).toContain("call computer_observe to open it");
    expect(shellFor(false, true)).toContain("call browser_snapshot,");
    expect(shellFor(false, false)).not.toContain("open a display");
  });

  it("names create_child_routine in schedule_create only for a run with teammates offered it", () => {
    const scheduleFor = (fleetManagement: boolean, hasTeammates = true) =>
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: true,
        groupId: null,
        trigger: "user",
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
        fleetManagement,
        hasTeammates,
      }).find((tool) => tool.name === "schedule_create")?.description;

    expect(scheduleFor(true)).toContain("create_child_routine");
    expect(scheduleFor(false)).not.toContain("create_child_routine");
    expect(scheduleFor(true, false)).not.toContain("create_child_routine");
  });

  it("offers spawn_bot only to a run whose user may create bots", () => {
    const offered = (createBotsAllowed: boolean) =>
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: true,
        groupId: null,
        trigger: "user",
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
        fleetManagement: true,
        createBotsAllowed,
      }).some((tool) => tool.name === "spawn_bot");

    expect(offered(true)).toBe(true);
    expect(offered(false)).toBe(false);
  });

  it("allows only the owner's own recurring timer, never a test run or group", () => {
    const run = {
      trigger: "routine",
      userId: "owner",
      routineId: "r1",
      clientNonce: routineTimerNonce("r1", "2026-01-01T00:00:00Z"),
    };
    expect(canEmitBotEvent(run, "owner", null)).toBe(true);
    expect(canEmitBotEvent({ ...run, routineId: "r2" }, "owner", null)).toBe(false);
    expect(canEmitBotEvent(run, "someone", null)).toBe(false);
    expect(canEmitBotEvent(run, "owner", "group")).toBe(false);
  });
  it("offers emit_event only to owner-started runs with bot events on", () => {
    const offered = (spaceEventsEnabled: boolean, trigger = "user", messagingChannelRun = false) =>
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: true,
        groupId: null,
        trigger,
        semanticMemoryEnabled: false,
        messagingChannelRun,
        spaceEventsEnabled,
      }).some((tool) => tool.name === "emit_event");

    expect(offered(true)).toBe(true);
    expect(offered(true, "routine")).toBe(true);
    expect(offered(true, "messaging")).toBe(false);
    expect(offered(true, "messaging", true)).toBe(false);
    expect(offered(true, "webhook")).toBe(false);
    expect(offered(false)).toBe(false);
    expect(offered(true, BACKGROUND_HELPER_TRIGGER)).toBe(false);
  });

  it("hides bot computer tools when no computer is configured while keeping user computer and non-computer tools", () => {
    const offered = selectBuiltinToolsForRun({
      computerAvailable: false,
      graphicalToolsAllowed: false,
      pageBrowserAllowed: false,
      groupId: null,
      trigger: "user",
      semanticMemoryEnabled: false,
      messagingChannelRun: false,
      userComputer: true,
    }).map((tool) => tool.name);

    expect(COMPUTER_TOOL_NAMES.has("render_plot")).toBe(true);
    for (const name of COMPUTER_TOOL_NAMES) expect(offered).not.toContain(name);
    expect(offered).toContain("web_search");
    expect(offered).toContain("save_page");
    expect(offered).toContain("user_computer_shell");
  });
});
