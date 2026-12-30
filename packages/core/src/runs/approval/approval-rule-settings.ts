import type {
  EffectiveApprovalTarget,
  RpcInput,
  RpcOutput,
  ActionApprovalRule as StoredActionApprovalRule,
} from "@rakazo/contracts";
import {
  APPROVAL_RULES_CHANGED,
  BUILTIN_TOOL_NAMES,
  parseConnectionToolRuleValue,
} from "@rakazo/contracts";
import { humanizeToolName } from "../../messages/events.js";
import { errorCode } from "../../primitives/user-error.js";
import type { ActionApprovalRule, ApprovalMode } from "../action-approval.js";
import {
  connectorToolRequiresApproval,
  effectiveAwayMode,
  toolAllowsStandingApproval,
} from "../action-approval.js";
import {
  COMMON_SHELL_COMMAND_RULES,
  commandAllowsStandingApproval,
} from "./shell-command-safety.js";

/** The order rule lists group by: what goes through, what asks, what is refused. */
export const APPROVAL_RULE_EFFECTS = ["always_allow", "require_approval", "deny"] as const;

/**
 * Whether a rule with this effect does anything in this mode: Never ask honours only blocks, unless
 * "When you're away" uses Auto or Ask (where Allow and Ask rules still apply to away runs).
 */
export function approvalRuleApplies(
  mode: ApprovalMode | null | undefined,
  effect: ActionApprovalRule["effect"],
  awayMode?: ApprovalMode | null,
): boolean {
  if (effect === "deny" || mode !== "never") return true;
  return effectiveAwayMode(mode, awayMode) !== "never";
}

/**
 * The effects a person can switch a rule to. An older category rule can only be removed, and a tool
 * a person approves every time cannot be allowed, though it can still be blocked.
 */
export function approvalRuleEffectChoices(
  rule: ActionApprovalRule,
): ReadonlyArray<ActionApprovalRule["effect"]> {
  if (rule.matchKind === "category") return [];
  if (
    (rule.matchKind === "tool" && !toolAllowsStandingApproval(rule.matchValue)) ||
    (rule.matchKind === "command" && !commandAllowsStandingApproval(rule.matchValue))
  ) {
    return APPROVAL_RULE_EFFECTS.filter((effect) => effect !== "always_allow");
  }
  return APPROVAL_RULE_EFFECTS;
}

export type AppPermissionTool = RpcOutput<"connections/tools">[number];
export type AppToolPermission = ActionApprovalRule["effect"] | "default";
export type AppToolPermissionChange = { key: string; permission: AppToolPermission };

export function appToolPermissionChoices(
  mode: ApprovalMode | null | undefined,
  awayMode?: ApprovalMode | null,
) {
  return [
    { permission: "default", disabled: false },
    ...APPROVAL_RULE_EFFECTS.map((permission) => ({
      permission,
      disabled: !approvalRuleApplies(mode, permission, awayMode),
    })),
  ] satisfies { permission: AppToolPermission; disabled: boolean }[];
}

export function groupAppPermissionTools(tools: readonly AppPermissionTool[]) {
  const reads: AppPermissionTool[] = [];
  const other: AppPermissionTool[] = [];
  for (const tool of tools) {
    const name = tool.approvalKey?.startsWith("mcp__") ? tool.approvalKey : tool.name;
    const group = connectorToolRequiresApproval(name, tool.readOnly) ? other : reads;
    group.push(tool);
  }
  return { reads, other };
}

export function appToolRules(rules: readonly StoredActionApprovalRule[]) {
  return new Map(
    rules
      .filter((rule) => rule.matchKind === "tool")
      .map((rule) => [rule.matchValue.toLowerCase(), rule]),
  );
}

type AppToolPermissionRequest =
  | { kind: "set"; input: RpcInput<"approvalRules/set"> }
  | { kind: "remove"; input: RpcInput<"approvalRules/remove"> };

export function appToolPermissionRequest(
  { key, permission }: AppToolPermissionChange,
  rules: ReturnType<typeof appToolRules>,
  expectedTarget: EffectiveApprovalTarget,
): AppToolPermissionRequest | undefined {
  if (permission === "default") {
    const rule = rules.get(key.toLowerCase());
    return rule ? { kind: "remove", input: { id: rule.id, expectedTarget } } : undefined;
  }
  return {
    kind: "set",
    input: { effect: permission, matchKind: "tool", matchValue: key, expectedTarget },
  };
}

export function appToolPermissionActions(permissions: {
  data: RpcOutput<"approvalRules/effective"> | undefined;
  refetch: () => Promise<unknown>;
}) {
  const snapshot = permissions.data;
  const rules = appToolRules(snapshot?.rules ?? []);
  return {
    rules,
    async save(
      selection: AppToolPermissionChange,
      rpc: {
        set(input: RpcInput<"approvalRules/set">): Promise<unknown>;
        remove(input: RpcInput<"approvalRules/remove">): Promise<unknown>;
      },
    ) {
      if (!snapshot) return;
      const request = appToolPermissionRequest(selection, rules, snapshot.target);
      if (request?.kind === "remove") await rpc.remove(request.input);
      if (request?.kind === "set") await rpc.set(request.input);
    },
    onFailed(error: unknown) {
      if (errorCode(error) === APPROVAL_RULES_CHANGED) return permissions.refetch();
    },
  };
}

const APP_TOOL_RULE_PREFIX = "app-tool/";

export function appToolApprovalKey(route?: {
  connectionId?: string;
  connectorId: string;
  resourceId?: string;
  toolName: string;
}): string | undefined {
  if (!route?.connectionId || !route.resourceId) return undefined;
  return (
    APP_TOOL_RULE_PREFIX + JSON.stringify([route.connectorId, route.resourceId, route.toolName])
  );
}

export function connectorToolApprovalIdentity(
  name: string,
  route?: Parameters<typeof appToolApprovalKey>[0],
  previousName?: string,
) {
  const approvalName = route?.connectionId ? route.toolName : name;
  const aliases = approvalName === name ? [] : [name];
  const appKey = appToolApprovalKey(route);
  if (appKey) aliases.push(appKey);
  if (previousName) aliases.push(previousName);
  return { name: approvalName, aliases };
}

/** A site reads as itself; a tool, app or older category by its name. */
export function approvalRuleLabel(rule: ActionApprovalRule): string {
  if (rule.matchKind === "connection_tool") {
    const target = parseConnectionToolRuleValue(rule.matchValue);
    if (target) return `${connectionToolActionLabel(target.path)} · ${target.connectionName}`;
  }
  if (rule.matchKind === "site") return rule.matchValue;
  if (rule.matchKind === "command") return `Shell · ${rule.matchValue}`;
  if (rule.matchKind === "tool" && rule.matchValue.startsWith(APP_TOOL_RULE_PREFIX)) {
    try {
      const parts: unknown = JSON.parse(rule.matchValue.slice(APP_TOOL_RULE_PREFIX.length));
      if (Array.isArray(parts) && typeof parts[1] === "string" && typeof parts[2] === "string") {
        return `${humanizeToolName(parts[1])} · ${humanizeToolName(parts[2])}`;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return humanizeToolName(rule.matchValue);
}

export function connectionToolActionLabel(path: string): string {
  return humanizeToolName(
    path
      .replace(/^tools(?=[.[])/, "")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/[.[\]"'-]+/g, " "),
  );
}

export function approvalRulePath(rule: ActionApprovalRule): string | undefined {
  return rule.matchKind === "connection_tool"
    ? parseConnectionToolRuleValue(rule.matchValue)?.path
    : undefined;
}

/** The target within one match kind. Connection paths keep their case and ignore the display name. */
export function approvalRuleTargetKey(matchKind: string, matchValue: string): string {
  if (matchKind === "connection_tool") {
    const target = parseConnectionToolRuleValue(matchValue);
    if (target) return JSON.stringify([target.connectionId, target.path]);
  }
  return matchValue.toLowerCase();
}

export function withSavedApprovalRule(
  current: StoredActionApprovalRule[],
  saved: StoredActionApprovalRule,
): StoredActionApprovalRule[] {
  const target = approvalRuleTargetKey(saved.matchKind, saved.matchValue);
  return [
    ...current.filter(
      (rule) =>
        rule.matchKind !== saved.matchKind ||
        approvalRuleTargetKey(rule.matchKind, rule.matchValue) !== target,
    ),
    saved,
  ];
}

/** A built-in tool or shell command a person can add a rule for. */
export type ApprovalRuleChoice = {
  matchKind: "tool" | "command";
  matchValue: string;
  label: string;
};

/**
 * What the rule picker lists: every built-in tool and common shell command that has no rule yet,
 * by name. Apps are left out: an app rule matches a kind guessed from the action's name, which
 * some providers' actions lack.
 */
export function approvalRuleChoices(
  rules: ReadonlyArray<ActionApprovalRule>,
): ApprovalRuleChoice[] {
  const takenTools = new Set(
    rules.filter((rule) => rule.matchKind === "tool").map((rule) => rule.matchValue.toLowerCase()),
  );
  const takenCommands = new Set(
    rules
      .filter((rule) => rule.matchKind === "command")
      .map((rule) => rule.matchValue.toLowerCase()),
  );
  const toolChoices = BUILTIN_TOOL_NAMES.filter((name) => !takenTools.has(name)).map(
    (name): ApprovalRuleChoice => ({
      matchKind: "tool",
      matchValue: name,
      label: humanizeToolName(name),
    }),
  );
  const commandChoices = COMMON_SHELL_COMMAND_RULES.filter((cmd) => !takenCommands.has(cmd)).map(
    (cmd): ApprovalRuleChoice => ({
      matchKind: "command",
      matchValue: cmd,
      label: cmd,
    }),
  );
  return [...toolChoices, ...commandChoices].sort((a, b) => a.label.localeCompare(b.label));
}

type ApprovalRuleChoiceGroup = {
  kind: "command" | "tool";
  choices: ApprovalRuleChoice[];
};

/** Split filtered rule choices into non-empty shell command and built-in tool groups. */
export function approvalRuleChoiceGroups(
  choices: ReadonlyArray<ApprovalRuleChoice>,
): ApprovalRuleChoiceGroup[] {
  const commands = choices.filter((choice) => choice.matchKind === "command");
  const tools = choices.filter((choice) => choice.matchKind === "tool");
  return [
    ...(commands.length > 0 ? [{ kind: "command" as const, choices: commands }] : []),
    ...(tools.length > 0 ? [{ kind: "tool" as const, choices: tools }] : []),
  ];
}
