import type {
  EffectiveApprovalTarget,
  RpcInput,
  RpcOutput,
  ScopedBatchAction,
  ActionApprovalRule as StoredActionApprovalRule,
} from "@rakazo/contracts";
import {
  APPROVAL_RULES_CHANGED,
  BUILTIN_TOOL_NAMES,
  CATALOG_APPROVAL_TOOL,
  connectionToolRuleValue,
  isBuiltinToolName,
  parseConnectionToolRuleValue,
} from "@rakazo/contracts";
import { humanizeToolName } from "../../messages/events.js";
import { errorCode } from "../../primitives/user-error.js";
import type { ActionApprovalRule, ApprovalCall, ApprovalMode } from "../action-approval.js";
import {
  approvalRuleTargetKey,
  connectorToolRequiresApproval,
  effectiveAwayMode,
  resolveActionApprovalForTools,
  shellCommandRuleInput,
  shellCommandVerdict,
  toolAllowsStandingApproval,
} from "../action-approval.js";
import { approvalRequestRoute, catalogApprovalDetails } from "./approval-request.js";
import {
  COMMON_SHELL_COMMAND_RULES,
  commandAllowsStandingApproval,
} from "./shell-command-safety.js";

/** Whether a bot's own rules decide a tool or site differently than `rules` do without them. */
export function botRulesDecide(
  botRules: readonly ActionApprovalRule[],
  rules: readonly ActionApprovalRule[],
  call: ApprovalCall,
): boolean {
  const own = botRules.map((rule) => ({ ...rule, forBot: true }));
  const source = (candidates: ActionApprovalRule[]) =>
    resolveActionApprovalForTools({ ...call, rules: candidates }).source;
  return source([...rules, ...own]) !== source([...rules]);
}

/** What an Always allow answer covers: one site, shell commands, or the tools or batch actions. */
export type StandingApproval = {
  site?: string;
  commands?: readonly string[];
  tools: ReadonlyArray<string | ScopedBatchAction>;
};

/** The rules that answer saves. */
export function standingApprovalRules({
  site,
  commands,
  tools,
}: StandingApproval): ActionApprovalRule[] {
  const effect = "always_allow";
  if (site) return [{ effect, matchKind: "site", matchValue: site }];
  if (commands?.length)
    return commands.map((matchValue) => ({ effect, matchKind: "command", matchValue }));
  return tools.map((tool) =>
    typeof tool === "string"
      ? { effect, matchKind: "tool", matchValue: tool }
      : { effect, matchKind: "connection_tool", matchValue: connectionToolRuleValue(tool) },
  );
}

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

/** A stored call awaiting an answer, under the names the gate resolves it by. */
export function storedApprovalCall(
  effect: { kind: string; request: unknown },
  { site, tools }: StandingApproval,
): ApprovalCall {
  const catalog = catalogApprovalDetails(effect.request, CATALOG_APPROVAL_TOOL);
  const { name, aliases } = connectorToolApprovalIdentity(
    effect.kind,
    approvalRequestRoute(effect.request, CATALOG_APPROVAL_TOOL),
    catalog?.toolName,
  );
  const viaConnector = !isBuiltinToolName(effect.kind);
  if (site || tools.every((tool) => tool === effect.kind))
    return {
      viaConnector,
      tools: [{ name, aliases }],
      site,
      ...shellCommandRuleInput(shellCommandVerdict(effect.kind, effect.request)),
    };
  return {
    viaConnector,
    tools: tools.map((tool) =>
      typeof tool === "string" ? { name: tool } : { ...tool, name: tool.path },
    ),
    wrapper: { name, aliases, forceAsk: tools.some((tool) => typeof tool !== "string") },
  };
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

/** A built-in tool, a shell command, or every site for one bot, that a person can add a rule for. */
export type ApprovalRuleChoice = {
  matchKind: "site" | "command" | "tool";
  matchValue: string;
  label: string;
};

export function initialRuleEffect({ matchKind }: ApprovalRuleChoice) {
  return matchKind === "site" ? "always_allow" : "require_approval";
}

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
  kind: ApprovalRuleChoice["matchKind"];
  choices: ApprovalRuleChoice[];
};

/** Split filtered rule choices into non-empty groups: every site, shell commands, built-in tools. */
export function approvalRuleChoiceGroups(
  choices: ReadonlyArray<ApprovalRuleChoice>,
): ApprovalRuleChoiceGroup[] {
  return (["site", "command", "tool"] as const)
    .map((kind) => ({ kind, choices: choices.filter((choice) => choice.matchKind === kind) }))
    .filter((group) => group.choices.length > 0);
}
