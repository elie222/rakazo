import { BUILTIN_TOOL_NAMES, connectionToolRuleValue } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import type { ActionApprovalRule, ApprovalCall, ApprovalMode } from "./approval/action-approval.js";
import {
  applyJudgeDecision,
  approvalCardExpires,
  approvalModeFromPreference,
  approvalPreferenceFromMode,
  approvalRuleApplies,
  approvalRuleChoices,
  approvalRuleEffectChoices,
  appToolApprovalKey,
  awayModeChoices,
  batchActions,
  connectorKindFromToolName,
  connectorToolApprovalIdentity,
  connectorToolRequiresApproval,
  decisiveActionApprovalRules,
  effectiveAwayMode,
  isApprovalAskBlock,
  isDirectOwnerChatRun,
  isOwnerStartedRun,
  isSecretAskBlock,
  lastingWriteKind,
  nextAwayModeForModeChange,
  planActionGate,
  receiptItems,
  repeatsDeniedAction,
  resolveActionApproval,
  resolveActionApprovalDetail,
  resolveActionApprovalForTools,
  shellCommandRuleInput,
  shellCommandVerdict,
  toolRequiresApproval,
  toolRequiresExplicitApproval,
  unattendedApprovalExpireAfterMs,
  watchToolRefusal,
  withSavedApprovalRule,
} from "./approval/action-approval.js";
import { groupAppPermissionTools } from "./approval/approval-rule-settings.js";

it("groups MCP tools by the full name used by the approval gate", () => {
  const tool = {
    name: "fetch_page",
    description: "Fetch a page",
    approvalKey: "mcp__web-search__fetch_page",
  };
  expect(groupAppPermissionTools([tool]).reads).toEqual([tool]);
});

describe("toolRequiresApproval", () => {
  it.each([
    { effect: "deny" as const, decision: "deny" },
    { effect: "require_approval" as const, decision: "ask" },
    { effect: "always_allow" as const, decision: "allow" },
  ])("keeps original and scoped tool rules effective: $effect", ({ effect, decision }) => {
    const tool = { name: "mail_send_email", aliases: ["mail_send_email__account"] };
    for (const matchValue of [tool.name, tool.aliases[0]!]) {
      expect(
        resolveActionApprovalForTools({
          tools: [tool],
          rules: [{ effect, matchKind: "tool", matchValue }],
        }).decision,
      ).toBe(decision);
    }
    expect(
      resolveActionApprovalForTools({
        tools: [tool],
        rules: [
          { effect: "always_allow", matchKind: "tool", matchValue: tool.aliases[0]! },
          { effect: "deny", matchKind: "tool", matchValue: tool.name },
        ],
      }).decision,
    ).toBe("deny");
  });

  it("requires approval for consequential builtins and connector writes", () => {
    expect(toolRequiresApproval("destination.write", true)).toBe(true);
    expect(toolRequiresApproval("secret_request", false)).toBe(true);
    expect(toolRequiresApproval("forget_secret", false)).toBe(true);
    expect(toolRequiresApproval("forget_memory", false)).toBe(true);
    expect(toolRequiresApproval("delete_shared_memory", false)).toBe(true);
    expect(toolRequiresApproval("skill_delete", false)).toBe(true);
    expect(toolRequiresApproval("remove_mcp_server", false)).toBe(true);
    expect(toolRequiresApproval("list_secrets", false)).toBe(false);
    // A random value the bot cannot read exposes nothing, and never replaces a saved credential.
    expect(toolRequiresApproval("generate_secret", false)).toBe(false);
    expect(toolRequiresApproval("delete_bot", false)).toBe(false);
    expect(toolRequiresApproval("delete_bot", true, true)).toBe(true);
    expect(toolRequiresApproval("delete_bot", true, false)).toBe(true);
    expect(toolRequiresApproval("archive_bot", false)).toBe(true);
    expect(toolRequiresApproval("cloud_agent_launch", false)).toBe(true);
    expect(toolRequiresApproval("create_space", false)).toBe(true);
    expect(toolRequiresExplicitApproval("create_space")).toBe(false);
    // The wallet owner approves every purchase on the provider's side.
    expect(toolRequiresApproval("request_purchase", false)).toBe(false);
    expect(toolRequiresApproval("purchase_status", false)).toBe(false);
    expect(toolRequiresExplicitApproval("archive_bot")).toBe(false);
  });

  it("does not gate read-only or local work", () => {
    for (const name of [
      "list_files",
      "computer_observe",
      "read_file",
      "write_file",
      "shell",
      "remember",
      "spawn_bot",
      "run_subagent",
    ]) {
      expect(toolRequiresApproval(name, false)).toBe(false);
    }
  });

  it("treats rewriting another bot's instructions as a normal consequential approval", () => {
    expect(toolRequiresApproval("set_child_instructions", false)).toBe(true);
    expect(toolRequiresExplicitApproval("set_child_instructions")).toBe(false);
  });

  it("treats a child bot's model as an ordinary approval", () => {
    expect(toolRequiresApproval("set_child_bot_model", false)).toBe(true);
    expect(toolRequiresExplicitApproval("set_child_bot_model")).toBe(false);
  });

  it("does not ask before grouping or scheduling other bots, like spawning one", () => {
    for (const name of ["create_group", "update_group", "create_child_routine", "spawn_bot"]) {
      expect(toolRequiresApproval(name, false)).toBe(false);
      expect(toolRequiresExplicitApproval(name)).toBe(false);
    }
  });

  it("never asks before reading the bots it manages or organizing the sidebar", () => {
    for (const name of ["list_fleet", "organize_bot", "update_bot"]) {
      expect(toolRequiresApproval(name, false)).toBe(false);
      expect(toolRequiresExplicitApproval(name)).toBe(false);
    }
  });

  it("gates connector executes except obvious reads", () => {
    expect(toolRequiresApproval("gmail_send_email", true)).toBe(true);
    expect(toolRequiresApproval("crm_create_note", true)).toBe(true);
    expect(toolRequiresApproval("get_contact", true)).toBe(false);
    expect(toolRequiresApproval("contacts_get", true)).toBe(false);
    expect(toolRequiresApproval("GMAIL_LIST_THREADS", true)).toBe(false);
    expect(toolRequiresApproval("list_messages", true)).toBe(false);
    expect(toolRequiresApproval("search_threads", true)).toBe(false);
    expect(toolRequiresApproval("find_user", true)).toBe(false);
    expect(toolRequiresApproval("read_inbox", true)).toBe(false);
    expect(toolRequiresApproval("contacts_get_or_create", true)).toBe(true);
    expect(toolRequiresApproval("notion_search_and_update", true)).toBe(true);
    expect(toolRequiresApproval("crm_get_then_upsert", true)).toBe(true);
    expect(toolRequiresApproval("github_get_and_lock_issue", true)).toBe(true);
  });
});

describe("connectorToolRequiresApproval", () => {
  it("matches read-only connector tool names", () => {
    expect(connectorToolRequiresApproval("list_items")).toBe(false);
    expect(connectorToolRequiresApproval("send_message")).toBe(true);
  });

  it("reads words separated by hyphens", () => {
    expect(connectorToolRequiresApproval("gmail-find-email", true)).toBe(false);
    expect(connectorToolRequiresApproval("google_calendar-list-events", true)).toBe(false);
    expect(connectorToolRequiresApproval("gmail-send-email", true)).toBe(true);
    expect(connectorToolRequiresApproval("google_sheets-get-or-create-row", true)).toBe(true);
    expect(connectorToolRequiresApproval("hubspot-find-and-update-contact", true)).toBe(true);
  });

  it("requires approval for a declared write whatever its name says", () => {
    expect(connectorToolRequiresApproval("read_profile_card", false)).toBe(true);
    expect(connectorToolRequiresApproval("find_validator_record", false)).toBe(true);
    expect(connectorToolRequiresApproval("read_profile_card", true)).toBe(false);
    expect(connectorToolRequiresApproval("read_profile_card")).toBe(false);
  });

  it("never lets a declared read relax a mutating or ambiguous name", () => {
    expect(connectorToolRequiresApproval("delete_item", true)).toBe(true);
    expect(connectorToolRequiresApproval("get_or_create_contact", true)).toBe(true);
    expect(connectorToolRequiresApproval("profile_card", true)).toBe(true);
  });

  it("still requires approval for a declared read whose name says load", () => {
    expect(connectorToolRequiresApproval("warehouse-load-rows", true)).toBe(true);
  });

  it("lets a vetted read run whatever verb its name uses", () => {
    expect(connectorToolRequiresApproval("GMAIL_FETCH_EMAILS", undefined, true)).toBe(false);
    expect(connectorToolRequiresApproval("warehouse-load-rows", true, true)).toBe(false);
    expect(connectorToolRequiresApproval("profile_card", true, true)).toBe(false);
  });

  it("keeps asking for a vetted read whose name or declaration says it writes", () => {
    expect(connectorToolRequiresApproval("GMAIL_SEND_EMAIL", undefined, true)).toBe(true);
    expect(connectorToolRequiresApproval("get_or_create_contact", true, true)).toBe(true);
    expect(connectorToolRequiresApproval("profile_card", false, true)).toBe(true);
  });

  it("asks for a tool whose only claim to be a read is the server's own hint", () => {
    expect(connectorToolRequiresApproval("GMAIL_FETCH_EMAILS", true)).toBe(true);
    expect(connectorToolRequiresApproval("transfer_funds", true)).toBe(true);
    expect(connectorToolRequiresApproval("GMAIL_FETCH_EMAILS")).toBe(true);
  });
});

describe("resolveActionApprovalDetail", () => {
  it("keeps a person's ask or block rule ahead of a vetted read", () => {
    const base = { toolName: "GMAIL_FETCH_EMAILS", readOnly: true, vettedRead: true };
    expect(resolveActionApprovalDetail({ ...base, rules: [] }).decision).toBe("allow");
    for (const [matchKind, matchValue] of [
      ["tool", "GMAIL_FETCH_EMAILS"],
      ["connector", "gmail"],
    ] as const) {
      expect(
        resolveActionApprovalDetail({
          ...base,
          rules: [{ effect: "require_approval", matchKind, matchValue }],
        }).decision,
      ).toBe("ask");
      expect(
        resolveActionApprovalDetail({
          ...base,
          rules: [{ effect: "deny", matchKind, matchValue }],
        }).decision,
      ).toBe("deny");
    }
  });

  it("lets a watch use a vetted email read under an email ask rule", () => {
    const watch = {
      toolName: "GMAIL_FETCH_EMAILS",
      connectorKind: "gmail",
      readOnly: true,
      rules: [
        {
          effect: "require_approval" as const,
          matchKind: "category" as const,
          matchValue: "email",
        },
      ],
    };
    expect(watchToolRefusal(watch)).toContain("needs approval");
    expect(watchToolRefusal({ ...watch, vettedRead: true })).toBeNull();
  });

  it("does not count a vetted read as sending email", () => {
    const rules = [
      { effect: "require_approval" as const, matchKind: "category" as const, matchValue: "email" },
    ];
    const base = { toolName: "GMAIL_FETCH_EMAILS", connectorKind: "gmail", rules };
    expect(resolveActionApprovalDetail(base).decision).toBe("ask");
    expect(resolveActionApprovalDetail({ ...base, vettedRead: true }).decision).toBe("allow");
  });

  it("applies category rules to declared writes with read-looking names", () => {
    const rules = [
      { effect: "require_approval" as const, matchKind: "category" as const, matchValue: "email" },
    ];
    const base = { toolName: "gmail_read_thread", connectorKind: "gmail", rules };
    expect(resolveActionApprovalDetail(base).decision).toBe("allow");
    expect(resolveActionApprovalDetail({ ...base, readOnly: false }).decision).toBe("ask");
  });

  it("pipedream-connector-rule", () => {
    const deny = (matchValue: string) => [
      { effect: "deny" as const, matchKind: "connector" as const, matchValue },
    ];
    expect(
      resolveActionApprovalDetail({
        toolName: "gmail-delete-email",
        readOnly: false,
        rules: deny("gmail"),
      }).decision,
    ).toBe("deny");
    expect(
      resolveActionApprovalDetail({
        toolName: "google_calendar-delete-event",
        readOnly: false,
        rules: deny("google_calendar"),
      }).decision,
    ).toBe("deny");
    expect(
      resolveActionApprovalDetail({
        toolName: "gmail-delete-email",
        readOnly: false,
        rules: [{ effect: "require_approval", matchKind: "category", matchValue: "email" }],
      }).decision,
    ).toBe("ask");
  });
});

describe("isOwnerStartedRun", () => {
  it.each([
    ["user", false, true],
    ["call_end", false, false],
    ["follow_up", true, true],
    ["follow_up", false, false],
    ["routine", false, true],
    ["messaging", false, true],
    ["bot_message", true, false],
    ["spawn", true, false],
    ["tickets", true, false],
    ["webhook", true, false],
    ["resume", true, false],
    ["unknown", true, false],
  ])("treats %s (follow-up from user: %s) as owner-started: %s", (trigger, fromUser, expected) => {
    expect(isOwnerStartedRun(trigger, fromUser)).toBe(expected);
  });

  it("does not count a chat-app message from someone else", () => {
    expect(isOwnerStartedRun("messaging", false, true)).toBe(false);
  });
});

describe("approvalCardExpires", () => {
  it.each([
    ["routine", true],
    ["webhook", true],
    ["bot_message", true],
    ["spawn", true],
    ["tickets", true],
    ["user", false],
    ["messaging", false],
    ["follow_up", false],
  ])("expires a card from a %s run: %s", (trigger, expected) => {
    expect(approvalCardExpires(trigger)).toBe(expected);
  });
});

it("treats a declared write with a read-looking name as a write", () => {
  for (const name of ["read_profile_card", "find_validator_record", "get_status"]) {
    expect(toolRequiresApproval(name, true, false)).toBe(true);
  }
});

describe("isApprovalAskBlock", () => {
  it("detects allow/deny approval cards", () => {
    expect(
      isApprovalAskBlock({
        kind: "ask",
        approvalEffectId: "effect-1",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "always", label: "Always allow" },
          { id: "deny", label: "Deny" },
        ],
      }),
    ).toBe(true);
    expect(isApprovalAskBlock({ kind: "ask" })).toBe(false);
    expect(
      isApprovalAskBlock({
        kind: "ask",
        approvalEffectId: "effect-1",
        actions: [{ id: "deny", label: "No" }],
      }),
    ).toBe(false);
    for (const ids of [["allow"], ["allow", "deny", "edit"]]) {
      expect(
        isApprovalAskBlock({
          kind: "ask",
          approvalEffectId: "effect-1",
          actions: ids.map((id) => ({ id, label: id })),
        }),
      ).toBe(false);
    }
  });
});

describe("isSecretAskBlock", () => {
  it("detects masked secret asks", () => {
    expect(isSecretAskBlock({ kind: "ask", input: "secret" })).toBe(true);
    expect(isSecretAskBlock({ kind: "ask", input: "text" })).toBe(false);
    expect(
      isSecretAskBlock({
        kind: "ask",
        input: "secret",
        approvalEffectId: "effect-1",
      }),
    ).toBe(false);
  });
});

describe("connectorKindFromToolName", () => {
  it("uses the first underscore segment", () => {
    expect(connectorKindFromToolName("gmail_send_email")).toBe("gmail");
  });

  it("prefers the longest matching connected provider slug", () => {
    expect(
      connectorKindFromToolName("microsoft_outlook_send_email", ["microsoft", "microsoft_outlook"]),
    ).toBe("microsoft_outlook");
  });

  it("matches a known kind before a hyphen and keeps the longest slug", () => {
    const kinds = ["gmail", "google_calendar", "github"];
    expect(connectorKindFromToolName("gmail-find-email", kinds)).toBe("gmail");
    expect(connectorKindFromToolName("gmail-delete-email", kinds)).toBe("gmail");
    expect(connectorKindFromToolName("gmail-bulk-archive-emails", kinds)).toBe("gmail");
    expect(connectorKindFromToolName("google_calendar-list-events", kinds)).toBe("google_calendar");
    expect(connectorKindFromToolName("google_calendar-delete-event", kinds)).toBe(
      "google_calendar",
    );
    expect(connectorKindFromToolName("gmail_send_email", kinds)).toBe("gmail");
    expect(
      connectorKindFromToolName("microsoft_outlook_send_email", ["microsoft", "microsoft_outlook"]),
    ).toBe("microsoft_outlook");
  });

  it("reads a plain slug before the first hyphen when no kind is known", () => {
    expect(connectorKindFromToolName("gmail-find-email")).toBe("gmail");
    expect(connectorKindFromToolName("google_calendar-list-events")).toBe("google_calendar");
    expect(connectorKindFromToolName("gmail_send_email")).toBe("gmail");
    expect(connectorKindFromToolName("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe("composio");
    expect(connectorKindFromToolName("mcp__server__tool")).toBe("mcp");
    expect(connectorKindFromToolName("mcp__server-tool")).toBe("mcp");
  });
});

describe("resolveActionApproval", () => {
  const alwaysAllowDestination: ActionApprovalRule[] = [
    { effect: "always_allow", matchKind: "tool", matchValue: "destination.write" },
  ];
  const requireEmail: ActionApprovalRule[] = [
    { effect: "require_approval", matchKind: "category", matchValue: "email" },
  ];
  const requireDestination: ActionApprovalRule[] = [
    { effect: "require_approval", matchKind: "tool", matchValue: "destination.write" },
  ];

  it("skips approval when always-allow matches", () => {
    expect(
      resolveActionApproval({
        toolName: "destination.write",
        rules: alwaysAllowDestination,
      }),
    ).toBe("allow");
  });

  it("requires approval for email even when always-allow would match another tool", () => {
    expect(
      resolveActionApproval({
        toolName: "gmail_send_email",
        rules: [...alwaysAllowDestination, ...requireEmail],
      }),
    ).toBe("ask");
  });

  it("does not apply consequential categories to connector reads", () => {
    expect(
      resolveActionApproval({
        toolName: "gmail_list_threads",
        rules: requireEmail,
      }),
    ).toBe("allow");
  });

  it("lets an explicit rule gate a tool that is exempt by default", () => {
    expect(
      resolveActionApproval({
        toolName: "shell",
        rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "shell" }],
      }),
    ).toBe("ask");
  });

  it("lets require_approval beat always-allow at the same specificity", () => {
    expect(
      resolveActionApproval({
        toolName: "destination.write",
        rules: [...alwaysAllowDestination, ...requireDestination],
      }),
    ).toBe("ask");
  });

  it("allows actions by default when no rules match", () => {
    expect(
      resolveActionApproval({
        toolName: "list_files",
        rules: [],
      }),
    ).toBe("allow");
    expect(
      resolveActionApproval({
        toolName: "destination.write",
        rules: [],
      }),
    ).toBe("allow");
  });

  it("lets a tool exception override a broader category rule", () => {
    expect(
      resolveActionApproval({
        toolName: "gmail_send_email",
        rules: [
          ...requireEmail,
          { effect: "always_allow", matchKind: "tool", matchValue: "gmail_send_email" },
        ],
      }),
    ).toBe("allow");
  });

  it("labels always-allow vs default allow", () => {
    expect(
      resolveActionApprovalDetail({
        toolName: "destination.write",
        rules: alwaysAllowDestination,
      }),
    ).toMatchObject({ decision: "allow", source: "always_allow" });
    expect(
      resolveActionApprovalDetail({
        toolName: "destination.write",
        rules: [],
      }),
    ).toMatchObject({ decision: "allow", source: "default" });
  });
});

describe("planActionGate", () => {
  const unruled = {
    decision: "allow" as const,
    source: "default" as const,
    matchingRules: [],
    decisiveRules: [],
  };
  const allowed = {
    decision: "allow" as const,
    source: "always_allow" as const,
    matchingRules: [],
    decisiveRules: [],
  };
  const asked = {
    decision: "ask" as const,
    source: "require_approval" as const,
    matchingRules: [],
    decisiveRules: [],
  };
  const blocked = {
    decision: "deny" as const,
    source: "deny" as const,
    matchingRules: [],
    decisiveRules: [],
  };
  const gate = (
    mode: ApprovalMode,
    overrides: Partial<Parameters<typeof planActionGate>[0]> = {},
  ) =>
    planActionGate({
      resolved: unruled,
      mode,
      consequential: true,
      checkerConfigured: true,
      ...overrides,
    });

  it("runs an unlisted change in Never ask, judges it in Auto and asks in Ask", () => {
    expect(gate("never")).toBe("allow");
    expect(gate("auto")).toBe("judge");
    expect(gate("ask")).toBe("ask");
  });

  it("asks in Auto when no approval model is set up", () => {
    expect(gate("auto", { checkerConfigured: false })).toBe("ask");
  });

  it("runs an allowlisted change in every mode without judging", () => {
    for (const mode of ["never", "auto", "ask"] as const) {
      expect(gate(mode, { resolved: allowed })).toBe("allow");
    }
  });

  it("refuses a blocked action in every mode, even one a person must approve", () => {
    for (const mode of ["never", "auto", "ask"] as const) {
      expect(gate(mode, { resolved: blocked })).toBe("deny");
      expect(gate(mode, { resolved: blocked, mandatory: true })).toBe("deny");
      expect(gate(mode, { resolved: blocked, consequential: false })).toBe("deny");
    }
  });

  it("asks for a purchase in Auto and Ask, past an allow rule, and still refuses a block", () => {
    for (const mode of ["auto", "ask"] as const) {
      expect(gate(mode, { purchase: true, consequential: false })).toBe("ask");
      expect(gate(mode, { purchase: true, resolved: allowed })).toBe("ask");
      expect(gate(mode, { purchase: true, resolved: blocked })).toBe("deny");
    }
  });

  it("runs a purchase in Never ask, where only a block or the spending limit stops it", () => {
    expect(gate("never", { purchase: true, consequential: false })).toBe("allow");
    expect(gate("never", { purchase: true, resolved: blocked })).toBe("deny");
  });

  it("runs reads in every mode", () => {
    for (const mode of ["never", "auto", "ask"] as const) {
      expect(gate(mode, { consequential: false })).toBe("allow");
    }
  });

  it("keeps an older ask rule asking, except in Never ask, which never waits", () => {
    expect(gate("never", { resolved: asked })).toBe("allow");
    expect(gate("auto", { resolved: asked })).toBe("ask");
    expect(gate("ask", { resolved: asked })).toBe("ask");
  });

  it("asks a person for an approval nothing else may give, in Auto and Ask", () => {
    expect(gate("auto", { mandatory: true, resolved: allowed })).toBe("ask");
    expect(gate("ask", { mandatory: true, resolved: allowed })).toBe("ask");
  });

  it("in Never ask runs even mandatory actions without asking (unless denied or stale connection)", () => {
    expect(gate("never", { mandatory: true })).toBe("allow");
    expect(gate("never", { purchase: true })).toBe("allow");
    expect(gate("never", { resolved: blocked })).toBe("deny");
  });
});

describe("approval modes from stored preferences", () => {
  it("maps both ways", () => {
    for (const mode of ["never", "auto", "ask"] as const) {
      expect(approvalModeFromPreference(approvalPreferenceFromMode(mode))).toBe(mode);
    }
    expect(approvalModeFromPreference({ enabled: true, skipApprovals: true })).toBe("never");
    expect(approvalModeFromPreference({ enabled: false, skipApprovals: false })).toBe("ask");
  });
});

describe("block rules", () => {
  const rule = (
    effect: ActionApprovalRule["effect"],
    matchKind: ActionApprovalRule["matchKind"],
    matchValue: string,
  ): ActionApprovalRule => ({ effect, matchKind, matchValue });

  it("wins over a narrower allow", () => {
    expect(
      resolveActionApprovalDetail({
        toolName: "GMAIL_SEND_EMAIL",
        connectorKind: "gmail",
        rules: [
          rule("deny", "connector", "gmail"),
          rule("always_allow", "tool", "gmail_send_email"),
        ],
      }),
    ).toMatchObject({ decision: "deny", source: "deny" });
  });

  it("blocks Composio's code tools, which can call any action, unless it is for a site", () => {
    const resolve = (deny: ActionApprovalRule) =>
      resolveActionApprovalDetail({
        toolName: "COMPOSIO_REMOTE_WORKBENCH",
        rules: [deny],
      }).decision;
    expect(resolve(rule("deny", "tool", "GMAIL_SEND_EMAIL"))).toBe("deny");
    expect(resolve(rule("deny", "site", "example.com"))).toBe("allow");
    expect(
      resolveActionApprovalDetail({
        toolName: "COMPOSIO_REMOTE_WORKBENCH",
        rules: [rule("always_allow", "tool", "GMAIL_SEND_EMAIL")],
      }),
    ).toMatchObject({ decision: "allow", source: "default" });
  });

  it("refuses a blocked tool in a change watch", () => {
    expect(
      watchToolRefusal({
        toolName: "gmail_list_messages",
        readOnly: true,
        rules: [rule("deny", "tool", "gmail_list_messages")],
      }),
    ).toContain("blocked");
  });
});

describe("decisiveActionApprovalRules", () => {
  const rule = (
    effect: ActionApprovalRule["effect"],
    matchKind: ActionApprovalRule["matchKind"],
    matchValue: string,
  ): ActionApprovalRule => ({ effect, matchKind, matchValue });

  it("reports only the most specific rule that asked", () => {
    const category = rule("require_approval", "category", "email");
    const tool = rule("require_approval", "tool", "gmail_send_email");
    const connector = rule("always_allow", "connector", "gmail");
    const resolved = resolveActionApprovalDetail({
      toolName: "GMAIL_SEND_EMAIL",
      connectorKind: "gmail",
      rules: [category, tool, connector],
    });

    expect(resolved).toMatchObject({ decision: "ask", source: "require_approval" });
    expect(decisiveActionApprovalRules(resolved)).toEqual([tool]);
  });

  it("reports the block rule even when a narrower allow also matched", () => {
    const block = rule("deny", "connector", "gmail");
    const allow = rule("always_allow", "tool", "gmail_send_email");
    const resolved = resolveActionApprovalDetail({
      toolName: "GMAIL_SEND_EMAIL",
      connectorKind: "gmail",
      rules: [block, allow],
    });

    expect(resolved).toMatchObject({ decision: "deny", source: "deny" });
    expect(decisiveActionApprovalRules(resolved)).toEqual([block]);
  });

  it("reports nothing when no saved rule decided", () => {
    expect(
      decisiveActionApprovalRules(
        resolveActionApprovalDetail({
          toolName: "GMAIL_SEND_EMAIL",
          connectorKind: "gmail",
          rules: [],
        }),
      ),
    ).toEqual([]);
    expect(
      decisiveActionApprovalRules(
        resolveActionApprovalDetail({
          toolName: "GMAIL_SEND_EMAIL",
          connectorKind: "gmail",
          rules: [rule("always_allow", "tool", "gmail_send_email")],
        }),
      ),
    ).toEqual([]);
  });
});

const BATCH_TOOL = "COMPOSIO_MULTI_EXECUTE_TOOL";

describe("batches", () => {
  const shape = { items: "tools", action: "tool_slug" };

  it("lists each action a batch runs, and flags an entry that names none", () => {
    expect(
      batchActions(shape, {
        tools: [{ tool_slug: "GMAIL_SEND_EMAIL" }, { tool_slug: "GMAIL_SEND_EMAIL" }],
      }),
    ).toEqual({ actions: ["GMAIL_SEND_EMAIL"], complete: true });
    expect(
      batchActions(shape, {
        tools: [{ tool_slug: "SLACK_SEND_MESSAGE" }, { arguments: {} }],
      }),
    ).toEqual({ actions: ["SLACK_SEND_MESSAGE"], complete: false });
    expect(batchActions(shape, { tools: [{ tool_slug: "  " }] })).toEqual({
      actions: [],
      complete: false,
    });
  });

  it("treats a batch that lists no actions as unreadable", () => {
    for (const args of [{ tools: [] }, {}, { tools: "GMAIL_SEND_EMAIL" }, null]) {
      expect(batchActions(shape, args)).toEqual({ actions: [], complete: false });
    }
  });

  const rules: ActionApprovalRule[] = [
    { effect: "always_allow", matchKind: "tool", matchValue: "GMAIL_SEND_EMAIL" },
    { effect: "deny", matchKind: "tool", matchValue: "HUBSPOT_DELETE_CONTACT" },
  ];

  it("allows a batch by rule only when every action is allowed", () => {
    expect(
      resolveActionApprovalForTools({ tools: [{ name: "GMAIL_SEND_EMAIL" }], rules }),
    ).toMatchObject({ decision: "allow", source: "always_allow" });
    expect(
      resolveActionApprovalForTools({
        tools: [{ name: "GMAIL_SEND_EMAIL" }, { name: "SLACK_SEND_MESSAGE" }],
        rules,
      }),
    ).toMatchObject({ decision: "allow", source: "default" });
  });

  it("blocks the whole batch when one action, the batch tool or its connector is blocked", () => {
    expect(
      resolveActionApprovalForTools({
        tools: [{ name: "GMAIL_SEND_EMAIL" }, { name: "HUBSPOT_DELETE_CONTACT" }],
        rules,
      }).decision,
    ).toBe("deny");
    expect(
      resolveActionApprovalForTools({
        tools: [{ name: "GMAIL_SEND_EMAIL" }],
        wrapper: { name: BATCH_TOOL, connectorKind: "composio" },
        rules: [...rules, { effect: "deny", matchKind: "connector", matchValue: "composio" }],
      }).decision,
    ).toBe("deny");
  });

  it("does not carry an always-allowed archive over to a send in the same batch tool", () => {
    const archived: ActionApprovalRule[] = [
      { effect: "always_allow", matchKind: "tool", matchValue: "gmail_archive_thread" },
    ];
    expect(
      resolveActionApprovalForTools({ tools: [{ name: "GMAIL_ARCHIVE_THREAD" }], rules: archived }),
    ).toMatchObject({ decision: "allow", source: "always_allow" });
    expect(
      resolveActionApprovalForTools({ tools: [{ name: "GMAIL_SEND_EMAIL" }], rules: archived }),
    ).toMatchObject({ decision: "allow", source: "default" });
  });

  it("lets the strictest action decide a mixed batch", () => {
    const mixed: ActionApprovalRule[] = [
      { effect: "always_allow", matchKind: "tool", matchValue: "GMAIL_ARCHIVE_THREAD" },
      { effect: "require_approval", matchKind: "tool", matchValue: "GMAIL_SEND_EMAIL" },
      { effect: "deny", matchKind: "tool", matchValue: "GMAIL_DELETE_MESSAGE" },
    ];
    const resolve = (...names: string[]) =>
      resolveActionApprovalForTools({ tools: names.map((name) => ({ name })), rules: mixed });
    expect(resolve("GMAIL_ARCHIVE_THREAD", "GMAIL_SEND_EMAIL")).toMatchObject({
      decision: "ask",
      source: "require_approval",
    });
    expect(
      resolve("GMAIL_SEND_EMAIL", "GMAIL_ARCHIVE_THREAD", "GMAIL_DELETE_MESSAGE").decision,
    ).toBe("deny");
    expect(resolve("GMAIL_ARCHIVE_THREAD", "GMAIL_LIST_THREADS")).toMatchObject({
      decision: "allow",
      source: "default",
    });
    expect(resolve()).toMatchObject({ decision: "allow", source: "default" });
  });

  it("matches a tool or category rule on the action inside the batch", () => {
    const tool = (name: string) => ({ name, connectorKind: connectorKindFromToolName(name) });
    expect(
      resolveActionApprovalForTools({
        tools: [tool("GMAIL_SEND_EMAIL")],
        wrapper: { name: BATCH_TOOL, connectorKind: "composio" },
        rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "GMAIL_SEND_EMAIL" }],
      }).decision,
    ).toBe("ask");
    const email: ActionApprovalRule[] = [
      { effect: "require_approval", matchKind: "category", matchValue: "email" },
    ];
    expect(
      resolveActionApprovalForTools({
        tools: [tool("GMAIL_SEND_EMAIL")],
        wrapper: { name: BATCH_TOOL, connectorKind: "composio" },
        rules: email,
      }).decision,
    ).toBe("ask");
    expect(
      resolveActionApprovalForTools({
        tools: [tool("GMAIL_LIST_THREADS")],
        wrapper: { name: BATCH_TOOL, connectorKind: "composio" },
        rules: email,
      }).decision,
    ).toBe("allow");
  });

  it("never lets an allow rule on the batch tool allow its actions", () => {
    expect(
      resolveActionApprovalForTools({
        tools: [{ name: "SLACK_SEND_MESSAGE" }],
        wrapper: { name: BATCH_TOOL },
        rules: [{ effect: "always_allow", matchKind: "tool", matchValue: BATCH_TOOL }],
      }),
    ).toMatchObject({ decision: "allow", source: "default" });
  });

  it("attributes a batch ask only to the action whose rule required it", () => {
    const gmailAsk: ActionApprovalRule = {
      effect: "require_approval",
      matchKind: "connector",
      matchValue: "gmail",
    };
    const gmailAllow: ActionApprovalRule = {
      effect: "always_allow",
      matchKind: "tool",
      matchValue: "GMAIL_SEND_EMAIL",
    };
    const purchaseAsk: ActionApprovalRule = {
      effect: "require_approval",
      matchKind: "category",
      matchValue: "purchase",
    };

    const resolved = resolveActionApprovalForTools({
      tools: [
        { name: "GMAIL_SEND_EMAIL", readOnly: false },
        { name: "STRIPE_CREATE_CHARGE", connectorKind: "stripe", readOnly: false },
      ],
      rules: [gmailAsk, gmailAllow, purchaseAsk],
    });

    expect(resolved).toMatchObject({ decision: "ask", source: "require_approval" });
    expect(resolved.matchingRules).toEqual(expect.arrayContaining([gmailAsk, purchaseAsk]));
    expect(decisiveActionApprovalRules(resolved)).toEqual([purchaseAsk]);
  });
});

describe("applyJudgeDecision", () => {
  it("maps pass and ask", () => {
    expect(applyJudgeDecision({ decision: "pass", consequential: true })).toBe("allow");
    expect(applyJudgeDecision({ decision: "ask", consequential: true })).toBe("ask");
  });

  it("fails closed on consequential checker errors and open on exempt", () => {
    expect(applyJudgeDecision({ decision: "error", consequential: true })).toBe("ask");
    expect(applyJudgeDecision({ decision: "error", consequential: false })).toBe("allow");
  });
});

describe("watchToolRefusal", () => {
  const rule = (matchKind: string, matchValue: string, effect = "require_approval") =>
    ({ effect, matchKind, matchValue }) as Parameters<typeof watchToolRefusal>[0]["rules"][number];

  it("allows only explicitly declared reads", () => {
    expect(watchToolRefusal({ toolName: "drive_files", readOnly: true, rules: [] })).toBeNull();
  });

  it.each(["brain_changed", "gmail_search_threads", "clickbot_tasks", "send_email"])(
    "refuses missing metadata even for %s",
    (toolName) => {
      expect(watchToolRefusal({ toolName, rules: [] })).toMatch(/can change data/);
      expect(watchToolRefusal({ toolName, readOnly: false, rules: [] })).toMatch(/can change data/);
    },
  );

  it("refuses a read the space's rules would ask about", () => {
    expect(
      watchToolRefusal({
        toolName: "brain_search",
        readOnly: true,
        rules: [rule("tool", "brain_search")],
      }),
    ).toMatch(/approval/);
    expect(
      watchToolRefusal({
        toolName: "brain_search",
        readOnly: true,
        rules: [rule("tool", "brain_search", "always_allow")],
      }),
    ).toBeNull();
  });
});

describe("every-site rules", () => {
  const everySite = (effect: ActionApprovalRule["effect"]): ActionApprovalRule => ({
    effect,
    matchKind: "site",
    matchValue: "*",
  });

  it("lets an Always ask for fetching outrank allowing every site", () => {
    expect(
      resolveActionApprovalDetail({
        toolName: "web_fetch",
        site: "example.com",
        rules: [
          everySite("always_allow"),
          { effect: "require_approval", matchKind: "tool", matchValue: "web_fetch" },
        ],
      }).decision,
    ).toBe("ask");
  });

  it("blocks every site-sending tool when every site is blocked", () => {
    expect(
      ["web_fetch", "paid_request"].map(
        (toolName) =>
          resolveActionApprovalDetail({
            toolName,
            site: "example.com",
            rules: [everySite("deny")],
          }).decision,
      ),
    ).toEqual(["deny", "deny"]);
  });
});

describe("one bot's rules", () => {
  const everySite = { matchKind: "site", matchValue: "*" } as const;
  const oneSite = { matchKind: "site", matchValue: "example.com" } as const;
  const fetching = { matchKind: "tool", matchValue: "web_fetch" } as const;
  const decide = (...rules: ActionApprovalRule[]) =>
    resolveActionApprovalDetail({ toolName: "web_fetch", site: "example.com", rules }).decision;

  const paidTool = { matchKind: "tool", matchValue: "paid_request" } as const;
  it.each([oneSite.matchValue, undefined])(
    "keeps a Paid request tool Ask against the bot's tool Allow (site %s)",
    (site) => {
      const ask = { ...paidTool, effect: "require_approval" } as const;
      const allow = { ...paidTool, effect: "always_allow", forBot: true } as const;
      const resolve = (...rules: ActionApprovalRule[]) =>
        resolveActionApprovalDetail({ toolName: paidTool.matchValue, site, rules }).decision;
      expect(resolve(ask, allow)).toBe("ask");
      expect(resolve({ ...ask, forBot: true })).toBe("ask");
      expect(resolve({ ...everySite, effect: "require_approval" })).toBe(site ? "ask" : "allow");
    },
  );

  it("keeps explicit paid request rules for both the URL and the purchase id in Ask and Auto", () => {
    const combinations = [everySite, oneSite, paidTool].reduce<ActionApprovalRule[][]>(
      (sets, target) =>
        sets.flatMap((set) => [
          set,
          ...(["always_allow", "require_approval", "deny"] as const).map((effect) => [
            ...set,
            { ...target, effect },
          ]),
        ]),
      [[]],
    );
    for (const site of [oneSite.matchValue, undefined]) {
      const resolve = (rules: ActionApprovalRule[]) =>
        resolveActionApprovalDetail({ toolName: paidTool.matchValue, site, rules });
      for (const mode of ["ask", "auto"] as const) {
        const gate = (resolved: ReturnType<typeof resolve>) =>
          planActionGate({ resolved, mode, consequential: Boolean(site), checkerConfigured: true });
        for (const account of combinations) {
          const base = resolve(account);
          if (
            !site &&
            account.some((rule) => rule.matchKind === "tool" && rule.effect === "require_approval")
          )
            expect(gate(base)).toBe("ask");
          for (const own of combinations) {
            const rules = [...account, ...own.map((rule) => ({ ...rule, forBot: true }))];
            const result = gate(resolve(rules));
            if (!own.length) expect(result).toBe(gate(base));
            if (base.source === "require_approval") expect(["ask", "deny"]).toContain(result);
            if (base.source === "deny") expect(result).toBe("deny");
          }
        }
      }
    }
  });

  it("win over an equally specific account rule, whichever is stricter or listed first", () => {
    for (const target of [everySite, oneSite, fetching]) {
      const allow = { ...target, effect: "always_allow" } as const;
      const ask = { ...target, effect: "require_approval" } as const;
      expect(decide(ask, { ...allow, forBot: true })).toBe("allow");
      expect(decide({ ...allow, forBot: true }, ask)).toBe("allow");
      expect(decide(allow, { ...ask, forBot: true })).toBe("ask");
    }
    expect(
      decide(
        { ...fetching, effect: "require_approval" },
        { ...everySite, effect: "always_allow", forBot: true },
      ),
    ).toBe("allow");
  });

  const shellCall = (command: string): ApprovalCall => ({
    tools: [{ name: "shell" }],
    ...shellCommandRuleInput(shellCommandVerdict("shell", { command })),
  });
  const MODES = ["ask", "auto", "never"] as const;
  const EFFECTS = ["always_allow", "require_approval", "deny"] as const;
  const strictness = (call: ApprovalCall, rules: ActionApprovalRule[], mode: ApprovalMode) =>
    ["allow", "judge", "ask", "deny"].indexOf(
      planActionGate({
        resolved: resolveActionApprovalForTools({ ...call, rules }),
        mode,
        consequential: true,
        checkerConfigured: true,
      }),
    );

  it("tell a built-in, an app action, an MCP tool and a shell command of one name apart", () => {
    const looser: string[] = [];
    for (const name of BUILTIN_TOOL_NAMES) {
      const route = {
        connectorId: "demo",
        resourceId: "mail",
        connectionId: "work",
        toolName: name,
      };
      const tool = (matchValue: string) => ({ matchKind: "tool", matchValue }) as const;
      const app = tool(appToolApprovalKey(route)!);
      const mcp = tool(`mcp__files__${name}`);
      const command = { matchKind: "command", matchValue: name } as const;
      const calls: Array<{ targets: object[]; call: ApprovalCall }> = [
        { targets: [tool(name)], call: { tools: [{ name }] } },
        {
          targets: [app],
          call: {
            viaConnector: true,
            tools: [connectorToolApprovalIdentity(`${name}__work`, route)],
          },
        },
        { targets: [mcp], call: { viaConnector: true, tools: [{ name: mcp.matchValue }] } },
        { targets: [command, tool("shell")], call: shellCall(`${name} --now`) },
      ];
      const rules = [tool(name), app, mcp, command].flatMap((target) =>
        EFFECTS.map((effect): ActionApprovalRule => ({ ...target, effect })),
      );
      for (const { targets, call } of calls)
        for (const mode of MODES)
          for (const account of [[], ...rules.map((rule) => [rule])]) {
            const alone = strictness(call, account, mode);
            for (const own of rules) {
              const allowed =
                own.effect === "always_allow" &&
                targets.some(
                  (target) =>
                    JSON.stringify(target) ===
                    JSON.stringify({ matchKind: own.matchKind, matchValue: own.matchValue }),
                );
              if (
                !allowed &&
                strictness(call, [...account, { ...own, forBot: true }], mode) < alone
              )
                looser.push(JSON.stringify({ call, mode, account, own }));
            }
          }
    }
    expect(looser).toEqual([]);
  });

  it("ask less often than the same rules of the account only where an Allow replaces an Ask", () => {
    const app = connectorToolApprovalIdentity("gmail_send_email__work", {
      connectorId: "demo",
      resourceId: "mail",
      connectionId: "work",
      toolName: "gmail_send_email",
    });
    const scoped = { connectionId: "server", connectionName: "Server", path: "mail.send" };
    const calls: ApprovalCall[] = [
      { tools: [{ name: "web_fetch" }], site: "example.com" },
      { tools: [{ name: "paid_request" }], site: "example.com" },
      { tools: [{ name: "schedule_create" }], site: "example.com" },
      { viaConnector: true, tools: [{ ...app, connectorKind: "gmail" }] },
      {
        viaConnector: true,
        tools: [{ name: scoped.path, connectionId: scoped.connectionId }],
        wrapper: { name: "mcp__server__batch", forceAsk: true },
      },
      shellCall("cargo publish"),
      shellCall("rm x && cargo publish"),
    ];
    const targets = [
      ...["web_fetch", "paid_request", "schedule_create", "shell"],
      ...[...app.aliases, app.name, "mcp__server__batch"],
    ]
      .map((matchValue): Omit<ActionApprovalRule, "effect"> => ({ matchKind: "tool", matchValue }))
      .concat([
        everySite,
        oneSite,
        { matchKind: "connector", matchValue: "gmail" },
        { matchKind: "category", matchValue: "email" },
        { matchKind: "connection_tool", matchValue: connectionToolRuleValue(scoped) },
        ...["rm", "cargo", "cargo publish"].map(
          (matchValue) => ({ matchKind: "command", matchValue }) as const,
        ),
      ]);
    const rules = targets.flatMap((target) =>
      EFFECTS.map((effect): ActionApprovalRule => ({ ...target, effect })),
    );
    const replaced = new Set<string>();
    for (const call of calls)
      for (const mode of MODES)
        for (const account of rules)
          for (const own of rules) {
            const together = strictness(call, [account, own], mode);
            const forBot = strictness(call, [account, { ...own, forBot: true }], mode);
            if (forBot >= together) continue;
            expect([account.effect, own.effect]).toEqual(["require_approval", "always_allow"]);
            replaced.add(`${own.matchValue} over ${account.matchValue}`);
          }
    const different = [...replaced].filter((pair) => {
      const [own, account] = pair.split(" over ");
      return own !== account;
    });
    expect(different.sort()).toEqual(["* over web_fetch", "web_fetch over *"]);
  });

  it("weigh a shell command's rules by the command they name", () => {
    const rule = (effect: ActionApprovalRule["effect"], matchValue: string, forBot = false) => ({
      effect,
      matchKind: matchValue === "shell" ? ("tool" as const) : ("command" as const),
      matchValue,
      forBot,
    });
    const allow = (value: string) => rule("always_allow", value, true);
    const gate = (command: string, ...rules: ActionApprovalRule[]) =>
      resolveActionApprovalForTools({ ...shellCall(command), rules }).source;
    // The bot's Allow replaces the account's Ask on that very command, not on a longer or shorter one.
    expect(gate("cargo publish", rule("require_approval", "cargo"), allow("cargo"))).toBe(
      "always_allow",
    );
    expect(gate("cargo publish", rule("require_approval", "cargo publish"), allow("cargo"))).toBe(
      "require_approval",
    );
    expect(gate("cargo publish", rule("require_approval", "cargo"), allow("cargo publish"))).toBe(
      "require_approval",
    );
    // Every part of a chain counts.
    const chain = "rm x && git push";
    expect(gate(chain, rule("require_approval", "rm"), allow("git push"))).toBe("require_approval");
    expect(gate(chain, rule("deny", "rm"), allow("git push"), allow("rm"))).toBe("deny");
    expect(gate(chain, rule("require_approval", "rm"), allow("git push"), allow("rm"))).toBe(
      "always_allow",
    );
    expect(gate(chain, allow("git push"))).toBe("default");
    // A command is more specific than the Shell tool, whoever saved it.
    expect(gate("git push", rule("require_approval", "git push"), allow("shell"))).toBe(
      "require_approval",
    );
    expect(gate("git push", rule("deny", "git push"), allow("shell"))).toBe("deny");
    expect(
      gate("git push", rule("always_allow", "git push"), rule("require_approval", "shell", true)),
    ).toBe("always_allow");
    expect(gate("git push", rule("always_allow", "git push"), rule("deny", "shell", true))).toBe(
      "deny",
    );
    // Nobody can always allow a wrapper, so a row saved elsewhere does nothing.
    expect(gate("bash -c 'rm x'", allow("bash"), allow("rm"))).toBe("default");
  });

  it("let Every site cover the page tools although it is not a rule for them", () => {
    // Without that, equally specific rules for two targets would leave the account's Ask standing.
    const allow = { ...everySite, effect: "always_allow", forBot: true } as const;
    for (const toolName of ["web_fetch", "browser_navigate"])
      expect(
        resolveActionApprovalDetail({
          toolName,
          site: oneSite.matchValue,
          rules: [{ effect: "require_approval", matchKind: "tool", matchValue: toolName }, allow],
        }).decision,
      ).toBe("allow");
    // A watch is no page visit: the bot may create routines, but the member asks about sites.
    expect(
      resolveActionApprovalDetail({
        toolName: "schedule_create",
        site: oneSite.matchValue,
        rules: [
          { ...everySite, effect: "require_approval" },
          { ...allow, matchKind: "tool", matchValue: "schedule_create" },
        ],
      }).decision,
    ).toBe("ask");
  });

  it("never pass a block, or an Ask for a more specific target", () => {
    const allowAll = { ...everySite, effect: "always_allow", forBot: true } as const;
    for (const target of [everySite, oneSite, fetching])
      expect(decide({ ...target, effect: "deny" }, allowAll)).toBe("deny");
    expect(decide({ ...oneSite, effect: "require_approval" }, allowAll)).toBe("ask");
    expect(
      decide({ ...oneSite, effect: "deny" }, { ...oneSite, effect: "always_allow", forBot: true }),
    ).toBe("deny");
  });
});

it("matches site rules ahead of tool rules", () => {
  const siteRule: ActionApprovalRule = {
    effect: "always_allow",
    matchKind: "site",
    matchValue: "example.com",
  };
  expect(
    resolveActionApprovalDetail({
      toolName: "web_fetch",
      site: "example.com",
      rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "web_fetch" }, siteRule],
    }).decision,
  ).toBe("allow");
  expect(
    resolveActionApprovalDetail({ toolName: "web_fetch", site: "other.com", rules: [siteRule] })
      .source,
  ).toBe("default");
});

describe("lastingWriteKind", () => {
  it("names the write that outlives the run", () => {
    expect(lastingWriteKind({ toolName: "schedule_create", args: { prompt: "p" } })).toBe(
      "routine",
    );
    expect(lastingWriteKind({ toolName: "create_child_routine", args: { prompt: "p" } })).toBe(
      "routine",
    );
    expect(lastingWriteKind({ toolName: "schedule_update", args: { on: "email" } })).toBe(
      "routine",
    );
    expect(
      lastingWriteKind({
        toolName: "schedule_update",
        args: { promptEdits: [{ find: "a", replace: "b" }] },
      }),
    ).toBe("routine");
    expect(lastingWriteKind({ toolName: "update_bot", args: { instructions: "i" } })).toBe(
      "instructions",
    );
  });

  it("leaves pauses, new times, other settings and other paths to their own rubric", () => {
    expect(lastingWriteKind({ toolName: "schedule_update", args: { active: false } })).toBe(
      undefined,
    );
    expect(lastingWriteKind({ toolName: "schedule_update", args: { cron: "0 9 * * *" } })).toBe(
      undefined,
    );
    expect(
      lastingWriteKind({
        toolName: "schedule_update",
        args: { prompt: "  ", promptEdits: [], active: false },
      }),
    ).toBe(undefined);
    expect(lastingWriteKind({ toolName: "update_bot", args: { model: "m" } })).toBe(undefined);
    expect(
      lastingWriteKind({ toolName: "update_bot", args: { model: "m", instructions: "  " } }),
    ).toBe(undefined);
    expect(
      lastingWriteKind({
        toolName: "update_bot",
        args: { instructions: "i", instructions_offset: 0 },
      }),
    ).toBe(undefined);
    // A null or blank offset is not a paged read: the update still writes the instructions.
    expect(
      lastingWriteKind({
        toolName: "update_bot",
        args: { instructions: "i", instructions_offset: null },
      }),
    ).toBe("instructions");
    expect(
      lastingWriteKind({
        toolName: "update_bot",
        args: { instructions: "i", instructionsOffset: "" },
      }),
    ).toBe("instructions");
    expect(
      lastingWriteKind({ toolName: "set_child_instructions", args: { instructions: "i" } }),
    ).toBe(undefined);
    expect(lastingWriteKind({ toolName: "remember", args: {} })).toBe(undefined);
  });
});

it("classifies schedule_update like schedule_create", () => {
  for (const name of ["schedule_create", "schedule_update"]) {
    expect(toolRequiresApproval(name, false)).toBe(false);
    expect(toolRequiresExplicitApproval(name)).toBe(false);
  }
});

it("requires approval for an agent connection", () => {
  expect(toolRequiresExplicitApproval("respond_agent_connection")).toBe(false);
  expect(toolRequiresApproval("respond_agent_connection", false)).toBe(true);
});

describe("repeatsDeniedAction", () => {
  const WRAPPER = "COMPOSIO_MULTI_EXECUTE_TOOL";
  const sent = { tools: [{ tool_slug: "GMAIL_SEND_EMAIL" }] };

  it("matches a plain tool whatever its arguments", () => {
    expect(
      repeatsDeniedAction({
        toolName: "shell",
        args: { command: "pwd" },
        denied: [{ command: "ls" }],
      }),
    ).toBe(true);
    expect(repeatsDeniedAction({ toolName: "shell", args: {}, denied: [] })).toBe(false);
  });

  it("allows a file attachment after a screenshot was denied", () => {
    expect(
      repeatsDeniedAction({
        toolName: "attach_file",
        args: { path: "report.txt" },
        denied: [{ screenshot: true }],
      }),
    ).toBe(false);
  });

  it("blocks a denied screenshot even if the filename changes", () => {
    expect(
      repeatsDeniedAction({
        toolName: "attach_file",
        args: { screenshot: true, name: "Screen" },
        denied: [{ screenshot: true }],
      }),
    ).toBe(true);
  });

  it("matches a multi-execute on any shared slug, ignoring case", () => {
    const args = (...slugs: string[]) => ({ tools: slugs.map((tool_slug) => ({ tool_slug })) });
    expect(
      repeatsDeniedAction({
        toolName: WRAPPER,
        args: args("GMAIL_LIST", "gmail_send_email"),
        denied: [sent],
      }),
    ).toBe(true);
    expect(
      repeatsDeniedAction({ toolName: WRAPPER, args: args("GMAIL_SEND_DRAFT"), denied: [sent] }),
    ).toBe(false);
    expect(repeatsDeniedAction({ toolName: WRAPPER, args: {}, denied: [sent] })).toBe(false);
  });
});

describe("receiptItems", () => {
  it("leaves out page lines named like the card's own rows, in the app's words", () => {
    const items = [
      { name: "Bananas", amount: "$3.00" },
      { name: " gesamt ", amount: "$1.00" },
      { name: "Gesamt: fällig", amount: "$1.00" },
      { name: "Gesamtpaket Socken", amount: "$9.00" },
      { name: "Auf der Schaltfläche", amount: "$1.00" },
    ];
    expect(receiptItems(items, ["Gesamt", "Auf der Schaltfläche"])).toEqual([
      { name: "Bananas", amount: "$3.00" },
      { name: "Gesamtpaket Socken", amount: "$9.00" },
    ]);
  });
});

it("replaces a renamed connection's rule while keeping a case-distinct path", () => {
  const rule = (id: string, path: string, name: string) => ({
    id,
    matchKind: "connection_tool" as const,
    matchValue: connectionToolRuleValue({ connectionId: "notes-1", path, connectionName: name }),
    effect: "always_allow" as const,
    createdAt: "2026-01-01T00:00:00Z",
  });
  const old = rule("old", "tools.notes.renameNote", "My notes");
  const otherCase = rule("other", "tools.notes.RenameNote", "My notes");
  const saved = rule("saved", "tools.notes.renameNote", "Personal notes");
  expect(withSavedApprovalRule([old, otherCase], saved)).toEqual([otherCase, saved]);
});

describe("approvalRuleChoices", () => {
  it("lists built-in tools by name and skips any that has a rule", () => {
    const choices = approvalRuleChoices([
      { effect: "require_approval", matchKind: "tool", matchValue: "Web_Search" },
      { effect: "deny", matchKind: "connector", matchValue: "shell" },
    ]);
    expect(choices).toContainEqual({ matchKind: "tool", matchValue: "shell", label: "Shell" });
    expect(choices.some((choice) => choice.matchValue === "web_search")).toBe(false);
    // Always approved by a person, but still worth blocking.
    expect(choices.some((choice) => choice.matchValue === "create_space")).toBe(true);
    const labels = choices.map((choice) => choice.label);
    expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b)));
  });
});

describe("approvalRuleApplies", () => {
  it("keeps only blocks in Never ask and every rule otherwise", () => {
    expect(approvalRuleApplies("never", "deny")).toBe(true);
    expect(approvalRuleApplies("never", "require_approval")).toBe(false);
    expect(approvalRuleApplies("never", "always_allow")).toBe(false);
    expect(approvalRuleApplies("never", "always_allow", "ask")).toBe(true);
    expect(approvalRuleApplies("never", "require_approval", "auto")).toBe(true);
    expect(approvalRuleApplies("never", "always_allow", "never")).toBe(false);
    expect(approvalRuleApplies("ask", "always_allow")).toBe(true);
    expect(approvalRuleApplies(null, "require_approval")).toBe(true);
  });
});

describe("away approval mode", () => {
  it("treats direct owner chat messages separately from routines and external triggers", () => {
    expect(isDirectOwnerChatRun("user", false)).toBe(true);
    expect(isDirectOwnerChatRun("follow_up", true)).toBe(true);
    expect(isDirectOwnerChatRun("follow_up", false)).toBe(false);
    expect(isDirectOwnerChatRun("messaging", false, false)).toBe(true);
    expect(isDirectOwnerChatRun("messaging", false, true)).toBe(false);
    expect(isDirectOwnerChatRun("routine", false)).toBe(false);
    expect(isDirectOwnerChatRun("webhook", false)).toBe(false);
    expect(isDirectOwnerChatRun("tickets", false)).toBe(false);
    expect(isDirectOwnerChatRun("bot_message", false)).toBe(false);
  });

  it("clamps effectiveAwayMode so away runs are never looser than main mode", () => {
    expect(effectiveAwayMode("ask", "never")).toBe("ask");
    expect(effectiveAwayMode("auto", "never")).toBe("auto");
    expect(effectiveAwayMode("auto", "ask")).toBe("ask");
    expect(effectiveAwayMode("never", "ask")).toBe("ask");
    expect(effectiveAwayMode("never", "auto")).toBe("auto");
    expect(effectiveAwayMode("never", null)).toBe("never");
  });

  it("uses progressive disclosure for awayModeChoices and preserves stricter defaults on mode switch", () => {
    expect(awayModeChoices("ask", true)).toEqual([]);
    expect(awayModeChoices("auto", true)).toEqual(["auto", "ask"]);
    expect(awayModeChoices("never", true)).toEqual(["never", "auto", "ask"]);
    expect(awayModeChoices("never", false)).toEqual(["never", "ask"]);
    expect(nextAwayModeForModeChange("ask", "ask", "never", true)).toBe("ask");
    expect(nextAwayModeForModeChange("auto", "auto", "never", true)).toBe("auto");
    expect(nextAwayModeForModeChange("never", "never", "auto", true)).toBe("auto");
    expect(nextAwayModeForModeChange("never", "ask", "auto", true)).toBe("ask");
    expect(nextAwayModeForModeChange("never", "never", "ask", true)).toBe("ask");
  });

  it("resolves direct vs away mode from preference", () => {
    const pref = { enabled: false, skipApprovals: true, awayMode: "ask" as const };
    expect(approvalModeFromPreference(pref, { direct: true })).toBe("never");
    expect(approvalModeFromPreference(pref, { direct: false })).toBe("ask");
  });
});

describe("approvalRuleEffectChoices", () => {
  it("never offers Allow for a tool a person approves every time", () => {
    const rule = (matchKind: "tool" | "category", matchValue: string) => ({
      effect: "require_approval" as const,
      matchKind,
      matchValue,
    });
    expect(approvalRuleEffectChoices(rule("tool", "suggest_approval_rule"))).toEqual([
      "require_approval",
      "deny",
    ]);
    expect(approvalRuleEffectChoices(rule("tool", "shell"))).toEqual([
      "always_allow",
      "require_approval",
      "deny",
    ]);
    expect(approvalRuleEffectChoices(rule("category", "email"))).toEqual([]);
  });

  it.each(["resume", "mcp__demo__resume", "installed__install-1__resume", "installed.resume.2"])(
    "omits standing approval for %s",
    (matchValue) => {
      expect(approvalRuleEffectChoices({ effect: "deny", matchKind: "tool", matchValue })).toEqual([
        "require_approval",
        "deny",
      ]);
    },
  );
});

describe("unattendedApprovalExpireAfterMs", () => {
  it("uses the deployment's span when it is a usable one", () => {
    expect(unattendedApprovalExpireAfterMs("7200000")).toBe(7_200_000);
    expect(unattendedApprovalExpireAfterMs(" 60000 ")).toBe(60_000);
    expect(unattendedApprovalExpireAfterMs("2592000000")).toBe(2_592_000_000);
  });

  it("keeps 30 minutes for a blank, unreadable or out-of-range value", () => {
    for (const raw of [undefined, "", "   ", "soon", "0", "-1000", "59999", "2592000001"]) {
      expect(unattendedApprovalExpireAfterMs(raw), String(raw)).toBe(30 * 60 * 1000);
    }
  });
});

describe("command approval rules", () => {
  it("resolves narrow command rules over tool rules and enforces deny and chaining", () => {
    const allowGitPush = {
      effect: "always_allow" as const,
      matchKind: "command" as const,
      matchValue: "git push",
    };
    const denyRm = {
      effect: "deny" as const,
      matchKind: "command" as const,
      matchValue: "rm",
    };
    const askShell = {
      effect: "require_approval" as const,
      matchKind: "tool" as const,
      matchValue: "shell",
    };

    expect(
      resolveActionApprovalDetail({
        toolName: "shell",
        commands: ["git push"],
        consequentialCommands: ["git push"],
        commandsAllowStanding: true,
        rules: [askShell, allowGitPush],
      }),
    ).toMatchObject({ decision: "allow", source: "always_allow" });

    expect(
      resolveActionApprovalDetail({
        toolName: "shell",
        commands: ["git push", "rm"],
        consequentialCommands: ["git push", "rm"],
        commandsAllowStanding: true,
        rules: [allowGitPush, denyRm],
      }),
    ).toMatchObject({ decision: "deny", source: "deny" });

    // Always allow is saved from a card about the bot's computer; the owner's still asks.
    const onOwnerComputer = {
      toolName: "user_computer_shell",
      commands: ["git push"],
      consequentialCommands: ["git push"],
      commandsAllowStanding: true,
    };
    expect(
      resolveActionApprovalDetail({ ...onOwnerComputer, rules: [allowGitPush] }),
    ).not.toMatchObject({ source: "always_allow" });
    expect(
      resolveActionApprovalDetail({
        ...onOwnerComputer,
        rules: [{ ...denyRm, matchValue: "git push" }],
      }),
    ).toMatchObject({ decision: "deny", source: "deny" });

    // A partial allow never covers an extra unallowed consequential command in a chain.
    expect(
      resolveActionApprovalDetail({
        toolName: "shell",
        commands: ["git push", "curl"],
        consequentialCommands: ["git push", "curl"],
        commandsAllowStanding: true,
        rules: [allowGitPush],
      }),
    ).toMatchObject({ decision: "allow", source: "default" });

    // Wrapper commands cannot be standing-allowed even if a rule row exists.
    expect(
      approvalRuleEffectChoices({ effect: "deny", matchKind: "command", matchValue: "bash" }),
    ).toEqual(["require_approval", "deny"]);
  });
});
