import type { ActionApprovalRule as StoredActionApprovalRule } from "@rakazo/contracts";
import {
  ALLOW_ANY_SITE_ANSWER,
  ANY_SITE_RULE_VALUE,
  canonicalBuiltinToolName,
  isBuiltinToolName,
  NATIVE_DEVICE_WRITES,
  parseConnectionToolRuleValue,
} from "@rakazo/contracts";

export { isSecretAskBlock } from "../asks/ask-kind.js";

import { urlSite } from "../primitives/egress.js";
import { isRecord } from "../primitives/records.js";
import {
  classifyShellCommand,
  commandAllowsStandingApproval,
  shellCommandArg,
} from "./approval/shell-command-safety.js";
import { argumentGiven, writesRoutinePrompt } from "./given-arguments.js";

const APPROVAL_REQUIRED_BUILTIN_TOOLS = new Set<string>([
  ...NATIVE_DEVICE_WRITES,
  "generate_image",
  "generate_video",
  "service_call",
  // Opening a page sends the full URL, including any private data in its path or query.
  "web_fetch",
  "browser_navigate",
  "archive_bot",
  "secret_request",
  "forget_secret",
  "forget_memory",
  "delete_shared_memory",
  "remove_mcp_server",
  // Permanent, and only for mail the bot received; its owner may still want it.
  "delete_email",
  "cloud_agent_launch",
  "cloud_agent_reply",
  "cloud_agent_cancel",
  "user_computer_shell",
  "user_computer_observe",
  "user_computer_act",
  "feedback",
  "send_email",
  "create_space",
  "set_child_bot_model",
  "claim_email_address",
  "skill_delete",
  "place_call",
  "respond_agent_connection",
  "set_child_instructions",
]);
const EXPLICIT_APPROVAL_BUILTIN_TOOLS = new Set(["suggest_approval_rule"]);

const READ_ONLY_CONNECTOR_PATTERN = /(^|[_-])(get|list|search|find|read)([_-]|$)/i;
/** App slug before a hyphenated action: letters and digits, with at most one underscore. */
const PLAIN_CONNECTOR_SLUG = /^[a-z0-9]+(?:_[a-z0-9]+)?$/;
const MUTATING_CONNECTOR_PATTERN =
  /(^|[_-])(accept|add|approve|archive|assign|buy|cancel|charge|checkout|close|commit|copy|create|delete|deploy|disable|enable|execute|forward|grant|invite|link|mark|merge|modify|move|patch|pay|post|publish|purchase|put|register|reject|remove|rename|replace|reply|reset|revoke|run|schedule|send|set|share|start|stop|submit|subscribe|trigger|unassign|unlink|unsubscribe|update|upload|upsert|write)([_-]|$)/i;
const COMPOUND_CONNECTOR_ACTION_PATTERN = /[_-](and|or|then)[_-]/i;

const EMAIL_CONNECTOR_SLUGS = new Set(["gmail", "outlook", "microsoft_outlook"]);
const PURCHASE_CONNECTOR_SLUGS = new Set(["stripe", "shopify", "paypal", "square"]);

/** `forBot` marks a rule saved for this bot alone, which replaces the member's other rule for its target. */
export type ActionApprovalRule = Pick<
  StoredActionApprovalRule,
  "effect" | "matchKind" | "matchValue"
> & { forBot?: boolean };

export function connectorKindFromToolName(toolName: string, connectorKinds: string[] = []): string {
  const normalizedTool = toolName.toLowerCase();
  const matched = connectorKinds
    .map((kind) => kind.toLowerCase())
    .filter(
      (kind) =>
        normalizedTool === kind ||
        normalizedTool.startsWith(`${kind}_`) ||
        normalizedTool.startsWith(`${kind}-`),
    )
    .sort((left, right) => right.length - left.length)[0];
  if (matched) return matched;
  const hyphen = normalizedTool.indexOf("-");
  if (hyphen > 0) {
    const slug = normalizedTool.slice(0, hyphen);
    if (PLAIN_CONNECTOR_SLUG.test(slug)) return slug;
  }
  const [segment] = toolName.split("_");
  return (segment ?? toolName).toLowerCase();
}

/**
 * `readOnly` is the connector tool's declared effect (for installed APIs, derived from the stored
 * HTTP method and read-only flag). A declared write always needs approval. A server's own read hint
 * never relaxes the name check: the server chooses both the name and the hint, and could lie.
 * `vettedRead` is a read declared by an integration provider that vets its tools' effects, which
 * frees a tool whose name names no read; a name that says it writes still asks.
 */
export function connectorToolRequiresApproval(
  toolName: string,
  readOnly?: boolean,
  vettedRead = false,
): boolean {
  if (readOnly === false) return true;
  if (MUTATING_CONNECTOR_PATTERN.test(toolName)) return true;
  if (COMPOUND_CONNECTOR_ACTION_PATTERN.test(toolName)) return true;
  if (vettedRead) return false;
  return !READ_ONLY_CONNECTOR_PATTERN.test(toolName);
}

/** Unattended watches require explicit read-only metadata and must respect approval rules. */
export function watchToolRefusal(input: {
  toolName: string;
  toolAliases?: readonly string[];
  readOnly?: boolean;
  vettedRead?: boolean;
  connectorKind?: string;
  rules: ActionApprovalRule[];
}): string | null {
  const { toolName, readOnly } = input;
  if (readOnly !== true) {
    return `${toolName} can change data, so a change trigger can't run it. Pick a read-only tool.`;
  }
  const decision = resolveActionApprovalDetail({
    toolName,
    viaConnector: true,
    toolAliases: input.toolAliases,
    connectorKind: input.connectorKind,
    readOnly,
    vettedRead: input.vettedRead,
    rules: input.rules,
  }).decision;
  if (decision === "deny") return `${toolName} is blocked, so a change trigger can't run it.`;
  if (decision === "ask") {
    return `${toolName} needs approval under this space's rules, and a change check cannot ask.`;
  }
  return null;
}

export function toolRequiresApproval(
  toolName: string,
  viaConnector: boolean,
  readOnly?: boolean,
  vettedRead = false,
): boolean {
  if (toolRequiresExplicitApproval(toolName)) return true;
  if (APPROVAL_REQUIRED_BUILTIN_TOOLS.has(toolName)) return true;
  if (viaConnector) return connectorToolRequiresApproval(toolName, readOnly, vettedRead);
  return false;
}

/**
 * Whether this call repeats one of `denied`, the requests a person denied for this tool earlier in
 * the run. A file attachment and a screenshot are distinct actions. A Composio multi-execute
 * repeats only when it shares an inner tool slug.
 */
export function repeatsDeniedAction(input: {
  toolName: string;
  args: unknown;
  denied: unknown[];
}): boolean {
  return input.denied.some((request) => {
    if (input.toolName === "browser_navigate") {
      // Both requests carry the normalized URL used for approval.
      return isRecord(request) && isRecord(input.args) && request.url === input.args.url;
    }
    if (input.toolName === "attach_file") {
      const screenshot = (args: unknown) => isRecord(args) && args.screenshot === true;
      return screenshot(request) === screenshot(input.args);
    }
    if (input.toolName !== "COMPOSIO_MULTI_EXECUTE_TOOL") return true;
    const before = innerToolSlugs(request);
    return innerToolSlugs(input.args).some((slug) => before.includes(slug));
  });
}

function innerToolSlugs(args: unknown): string[] {
  const tools = (args as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((item) => {
    const slug = (item as { tool_slug?: unknown } | null)?.tool_slug;
    return typeof slug === "string" && slug.trim() ? [slug.trim().toUpperCase()] : [];
  });
}

/** Security-boundary changes cannot be auto-reviewed or permanently allowed. */
export function toolRequiresExplicitApproval(toolName: string): boolean {
  return EXPLICIT_APPROVAL_BUILTIN_TOOLS.has(toolName);
}

const MCP_CONTINUATION_RULE_NAME =
  /^(?:resume|installed\.resume(?:\.\d+)?|(?:installed\.)?installed__[^.]+__resume(?:\.\d+)?|(?:mcp\.)?mcp__[^.]+__resume(?:\.\d+)?)$/;

/** Standing rules store only names, including legacy names from approval cards. */
export function toolAllowsStandingApproval(toolName: string): boolean {
  const name = toolName.trim().toLowerCase();
  return !toolRequiresExplicitApproval(name) && !MCP_CONTINUATION_RULE_NAME.test(name);
}

/**
 * A run the owner started: their own message in the app or a chat app they linked, a follow-up
 * they wrote or a routine, whose prompt they wrote. A chat-app message
 * from anyone else (`otherPersonChat`), bot messages, spawns, tickets and webhooks are not, nor is
 * anything new.
 */
export function isOwnerStartedRun(
  trigger: string,
  followUpFromUser: boolean,
  otherPersonChat = false,
): boolean {
  if (trigger === "follow_up") return followUpFromUser;
  if (trigger === "messaging") return !otherPersonChat;
  return trigger === "user" || trigger === "routine";
}

/**
 * A run the owner directly triggered in chat right now: their own message in the app or a linked
 * chat app, or a follow-up they wrote. Routines (crons), webhooks, tickets, bot messages, spawns,
 * and other people in shared channels are "when you're away" runs.
 */
export function isDirectOwnerChatRun(
  trigger: string,
  followUpFromUser: boolean,
  otherPersonChat = false,
): boolean {
  return trigger !== "routine" && isOwnerStartedRun(trigger, followUpFromUser, otherPersonChat);
}

/**
 * Runs nobody is watching when they ask: a schedule, a webhook, another bot (a message or a new
 * bot's first task) or a ticket started them. An approval card one of them posts expires unanswered after this long, and the action does
 * not run; a card from a chat someone is in stays open until answered.
 */
export const UNATTENDED_APPROVAL_EXPIRE_AFTER_MS = 30 * 60 * 1000;

/** One minute to thirty days, the same span the stuck-work settings accept. */
const UNATTENDED_APPROVAL_MIN_MS = 60 * 1000;
const UNATTENDED_APPROVAL_MAX_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How long an unattended approval card stays open, in ms: the deployment's
 * `UNATTENDED_APPROVAL_EXPIRE_AFTER_MS` when it names a span from one minute to thirty days,
 * else the 30-minute default. A routine that should wait for an evening approval and one that
 * should give up before the next tick cannot both use one constant.
 */
export function unattendedApprovalExpireAfterMs(
  raw: string | undefined = process.env.UNATTENDED_APPROVAL_EXPIRE_AFTER_MS,
): number {
  const value = raw?.trim() ? Number(raw) : Number.NaN;
  return Number.isFinite(value) &&
    value >= UNATTENDED_APPROVAL_MIN_MS &&
    value <= UNATTENDED_APPROVAL_MAX_MS
    ? value
    : UNATTENDED_APPROVAL_EXPIRE_AFTER_MS;
}

const UNATTENDED_TRIGGERS = new Set(["routine", "webhook", "bot_message", "spawn", "tickets"]);

export function approvalCardExpires(trigger: string): boolean {
  return UNATTENDED_TRIGGERS.has(trigger);
}

export type LastingWrite = "routine" | "instructions";

/**
 * The write that outlives the run an Auto Review is about, which gets its own narrow question:
 * a routine's words, or the bot's own instructions.
 * A routine update writes its words only when it changes its prompt or events; a pause or a new
 * time does not. Each is judged on the owner's own words only.
 */
export function lastingWriteKind(input: {
  toolName: string;
  args: Record<string, unknown>;
  ownComputerAction?: boolean;
}): LastingWrite | undefined {
  if (input.ownComputerAction) return undefined;
  if (input.toolName === "schedule_create" || input.toolName === "create_child_routine")
    return "routine";
  if (
    input.toolName === "schedule_update" &&
    (writesRoutinePrompt(input.args) ||
      argumentGiven(input.args.on) ||
      argumentGiven(input.args.watch))
  )
    return "routine";
  // A blank value leaves the instructions as they are, and a paged read (an offset) only returns
  // the settings, as the update reads its arguments.
  if (
    input.toolName === "update_bot" &&
    argumentGiven(input.args.instructions) &&
    !argumentGiven(input.args.instructions_offset ?? input.args.instructionsOffset)
  )
    return "instructions";
  return undefined;
}

/**
 * These send data to the site their url names, so explicit site rules apply to them, and
 * "Always allow" on a card naming that site allows the site, never the tool.
 */
export const SITE_SENDING_TOOLS: ReadonlySet<string> = new Set([
  "web_fetch",
  "browser_navigate",
  "paid_request",
]);

/**
 * The site an Always allow answer saves a rule for: the one the request goes to, or every site when
 * the owner allowed them all from a fetch's card.
 */
export function standingApprovalSite(
  effect: { kind: string; request: unknown },
  answer: string,
): string | undefined {
  if (!SITE_SENDING_TOOLS.has(effect.kind)) return undefined;
  if (answer === ALLOW_ANY_SITE_ANSWER)
    return effect.kind === "web_fetch" ? ANY_SITE_RULE_VALUE : undefined;
  const request = effect.request as { url?: unknown } | null;
  return typeof request?.url === "string" ? urlSite(request.url) : undefined;
}

/**
 * The shell commands an Always allow answer saves rules for: each consequential command prefix
 * when every segment allows standing rules (never broad shell/script wrappers).
 */
export function standingApprovalCommands(effect: {
  kind: string;
  request: unknown;
}): string[] | undefined {
  if (canonicalBuiltinToolName(effect.kind) !== "shell") return undefined;
  const request = effect.request as { command?: unknown } | null;
  if (typeof request?.command !== "string") return undefined;
  const verdict = classifyShellCommand(request.command);
  return verdict.allowsStandingCommandRule && verdict.consequentialCommandKeys.length > 0
    ? verdict.consequentialCommandKeys
    : undefined;
}

/**
 * Existing account grants cover fetches only. A bot's Every site also allows browser visits,
 * but neither grants paid requests or watches.
 */
function siteRuleCovers(
  rule: ActionApprovalRule,
  site: string,
  toolName: string | undefined,
): boolean {
  const value = rule.matchValue.toLowerCase();
  if (value !== ANY_SITE_RULE_VALUE) return value === site;
  return (
    rule.effect !== "always_allow" ||
    toolName === "web_fetch" ||
    (rule.forBot === true && toolName === "browser_navigate")
  );
}

function categoryMatches(
  category: string,
  toolName: string,
  connectorKind: string,
  readOnly: boolean | undefined,
  vettedRead: boolean | undefined,
): boolean {
  const normalized = category.toLowerCase();
  const consequential = connectorToolRequiresApproval(toolName, readOnly, vettedRead);
  if (normalized === "email") {
    if (EMAIL_CONNECTOR_SLUGS.has(connectorKind.toLowerCase())) return consequential;
    return consequential && /send.*mail|gmail_send|outlook_send/i.test(toolName);
  }
  if (normalized === "purchase") {
    if (PURCHASE_CONNECTOR_SLUGS.has(connectorKind.toLowerCase())) return consequential;
    return consequential && /purchase|pay_|charge|checkout|buy_/i.test(toolName);
  }
  return false;
}

/**
 * These run code inside Composio that can call any action, so a block scoped to one action could
 * be routed around through them. Any block that is not for a site matches them.
 */
const COMPOSIO_CODE_TOOLS = new Set(["composio_remote_workbench", "composio_remote_bash_tool"]);

function commandRuleCoversKey(ruleValue: string, commandKey: string): boolean {
  const rule = ruleValue.trim().toLowerCase();
  const key = commandKey.trim().toLowerCase();
  if (!rule || !key) return false;
  return key === rule || key.startsWith(`${rule} `);
}

const SHELL_COMMAND_RULE_TOOLS = new Set(["shell", "user_computer_shell"]);
/** Always allow is saved from a card about the bot's own computer, so it never covers the owner's. */
const STANDING_COMMAND_RULE_TOOL = "shell";

/** What a shell call's command runs, or undefined for any other call. */
export function shellCommandVerdict(toolName: string, args: unknown) {
  const command = SHELL_COMMAND_RULE_TOOLS.has(toolName)
    ? shellCommandArg((args ?? {}) as Record<string, unknown>)
    : undefined;
  return command === undefined ? undefined : classifyShellCommand(command);
}

/** The verdict as command rules match it. */
export function shellCommandRuleInput(verdict: ReturnType<typeof shellCommandVerdict>) {
  return {
    commands: verdict?.commandKeys,
    consequentialCommands: verdict?.consequentialCommandKeys,
    commandsAllowStanding: verdict?.allowsStandingCommandRule,
  };
}

function ruleMatches(
  rule: ActionApprovalRule,
  toolName: string,
  connectorKind: string,
  readOnly: boolean | undefined,
  vettedRead: boolean | undefined,
  site: string | undefined,
  commands: readonly string[] | undefined,
  consequentialCommands: readonly string[] | undefined,
  commandsAllowStanding: boolean | undefined,
): boolean {
  if (
    rule.effect === "deny" &&
    rule.matchKind !== "site" &&
    rule.matchKind !== "command" &&
    COMPOSIO_CODE_TOOLS.has(toolName.toLowerCase())
  ) {
    return true;
  }
  const value = rule.matchValue.toLowerCase();
  switch (rule.matchKind) {
    case "site":
      return site !== undefined && siteRuleCovers(rule, site, toolName.toLowerCase());
    case "command": {
      const canonical = canonicalBuiltinToolName(toolName.toLowerCase());
      if (!SHELL_COMMAND_RULE_TOOLS.has(canonical)) return false;
      if (rule.effect === "always_allow") {
        if (canonical !== STANDING_COMMAND_RULE_TOOL) return false;
        if (!commandsAllowStanding || !commandAllowsStandingApproval(value)) return false;
        const required = consequentialCommands?.length ? consequentialCommands : commands;
        return (
          Boolean(required?.length) && required!.every((cmd) => commandRuleCoversKey(value, cmd))
        );
      }
      return Boolean(commands?.some((cmd) => commandRuleCoversKey(value, cmd)));
    }
    case "tool":
      return rule.effect === "always_allow"
        ? toolName.toLowerCase() === value
        : canonicalBuiltinToolName(toolName.toLowerCase()) === canonicalBuiltinToolName(value);
    case "connector":
      return connectorKind.toLowerCase() === value;
    case "category":
      return categoryMatches(rule.matchValue, toolName, connectorKind, readOnly, vettedRead);
    default:
      return false;
  }
}

function ruleSpecificity(rule: ActionApprovalRule): number {
  switch (rule.matchKind) {
    case "site":
      // Every site is as broad as a rule for the tool, so asking about the tool still asks.
      return rule.matchValue === ANY_SITE_RULE_VALUE ? 3 : 4;
    case "command":
      return 4;
    case "connection_tool":
      return 4;
    case "tool":
      return 3;
    case "connector":
      return 2;
    case "category":
      return 1;
    default:
      return 0;
  }
}

/** The target within one match kind. Connection paths keep their case and ignore the display name. */
export function approvalRuleTargetKey(matchKind: string, matchValue: string): string {
  if (matchKind === "connection_tool") {
    const target = parseConnectionToolRuleValue(matchValue);
    if (target) return JSON.stringify([target.connectionId, target.path]);
  }
  return matchValue.toLowerCase();
}

/** Fetching or opening a page always goes to a site, so there Every site and the tool are one target. */
function ruleTarget(rule: ActionApprovalRule, toolName: string): string {
  return rule.matchValue === ANY_SITE_RULE_VALUE && SITE_SENDING_TOOLS.has(toolName)
    ? `tool:${toolName}`
    : `${rule.matchKind}:${approvalRuleTargetKey(rule.matchKind, rule.matchValue)}`;
}

/**
 * The most specific rules, once no block matched. Between equals an Ask wins, except that the bot's
 * own Allow replaces the member's other rules for the same target.
 */
function decidingRules(matching: ActionApprovalRule[], toolName: string): ActionApprovalRule[] {
  const highestSpecificity = Math.max(...matching.map(ruleSpecificity));
  const winners = matching.filter((rule) => ruleSpecificity(rule) === highestSpecificity);
  const allowed = new Set(
    winners
      .filter((rule) => rule.forBot && rule.effect === "always_allow")
      .map((rule) => ruleTarget(rule, toolName)),
  );
  return winners.filter((rule) => rule.forBot || !allowed.has(ruleTarget(rule, toolName)));
}

export type ActionApprovalSource =
  | "require_approval"
  | "always_allow"
  | "stale_connection"
  | "deny"
  | "default";

export type ActionApprovalResolved = {
  decision: "ask" | "allow" | "deny";
  source: ActionApprovalSource;
  matchingRules: ActionApprovalRule[];
  /** The rules that produced this decision; broader matches remain in `matchingRules`. */
  decisiveRules: ActionApprovalRule[];
};

/**
 * The saved rules responsible for an ask or block. Broader rules that also matched
 * are omitted so a refusal points at the decisive rule instead of every candidate.
 */
export function decisiveActionApprovalRules(
  resolved: ActionApprovalResolved,
): ActionApprovalRule[] {
  if (resolved.source !== "require_approval" && resolved.source !== "deny") return [];
  return resolved.decisiveRules.filter((rule) => rule.effect === resolved.source);
}

/**
 * Deterministic rule resolution. A block always wins, so a narrower allow cannot punch through it.
 * Otherwise the most specific rule decides, and `site`, the destination of an outbound fetch,
 * beats a rule for the tool. Between equally specific rules an Ask wins, unless the bot's own Allow
 * is for the same target. That Allow never lets a paid request through that the other rules ask
 * about, and one for a built-in never covers a connected app's action of the same name.
 */
export function resolveActionApprovalDetail(input: {
  toolName: string;
  viaConnector?: boolean;
  toolAliases?: readonly string[];
  connectorKind?: string;
  readOnly?: boolean;
  vettedRead?: boolean;
  site?: string;
  commands?: readonly string[];
  consequentialCommands?: readonly string[];
  commandsAllowStanding?: boolean;
  connectionId?: string;
  connectionRevision?: number;
  rules: ActionApprovalRule[];
}): ActionApprovalResolved {
  const connectorKind = input.connectorKind ?? connectorKindFromToolName(input.toolName);
  const staleAllows: ActionApprovalRule[] = [];
  const matchingRules = input.rules.filter((rule) => {
    if (rule.matchKind === "connection_tool") {
      const target = parseConnectionToolRuleValue(rule.matchValue);
      if (!target || target.connectionId !== input.connectionId || target.path !== input.toolName)
        return false;
      if (rule.effect === "always_allow" && target.connectionRevision !== input.connectionRevision)
        staleAllows.push(rule);
      return true;
    }
    if (rule.effect === "always_allow") {
      if (input.connectionId) return false;
      if (
        input.viaConnector &&
        rule.forBot &&
        rule.matchKind === "tool" &&
        isBuiltinToolName(canonicalBuiltinToolName(rule.matchValue.toLowerCase()))
      )
        return false;
    }
    return (
      ruleMatches(
        rule,
        input.toolName,
        connectorKind,
        input.readOnly,
        input.vettedRead,
        input.site,
        input.commands,
        input.consequentialCommands,
        input.commandsAllowStanding,
      ) ||
      (rule.matchKind === "tool" &&
        input.toolAliases?.some((alias) => alias.toLowerCase() === rule.matchValue.toLowerCase()))
    );
  });
  // Multiple standing `command` rules together can cover a chained shell command (e.g. `pnpm test` + `git commit`).
  const canonicalTool = canonicalBuiltinToolName(input.toolName.toLowerCase());
  const requiredCommands = input.consequentialCommands?.length
    ? input.consequentialCommands
    : input.commands;
  if (
    canonicalTool === STANDING_COMMAND_RULE_TOOL &&
    input.commandsAllowStanding &&
    requiredCommands &&
    requiredCommands.length > 1
  ) {
    const commandAllowRules = input.rules.filter(
      (rule) =>
        rule.matchKind === "command" &&
        rule.effect === "always_allow" &&
        commandAllowsStandingApproval(rule.matchValue),
    );
    const allCovered = requiredCommands.every((cmd) =>
      commandAllowRules.some((rule) => commandRuleCoversKey(rule.matchValue, cmd)),
    );
    if (allCovered) {
      for (const rule of commandAllowRules) {
        if (
          requiredCommands.some((cmd) => commandRuleCoversKey(rule.matchValue, cmd)) &&
          !matchingRules.includes(rule)
        ) {
          matchingRules.push(rule);
        }
      }
    }
  }
  if (matchingRules.length === 0) {
    return { decision: "allow", source: "default", matchingRules, decisiveRules: [] };
  }
  const denyingRules = matchingRules.filter((rule) => rule.effect === "deny");
  if (denyingRules.length > 0) {
    const highestSpecificity = Math.max(...denyingRules.map(ruleSpecificity));
    return {
      decision: "deny",
      source: "deny",
      matchingRules,
      decisiveRules: denyingRules.filter((rule) => ruleSpecificity(rule) === highestSpecificity),
    };
  }

  if (staleAllows.length > 0) {
    return {
      decision: "ask",
      source: "stale_connection",
      matchingRules,
      decisiveRules: staleAllows,
    };
  }
  const asking = (rules: ActionApprovalRule[]) =>
    decidingRules(rules, input.toolName.toLowerCase()).filter(
      (rule) => rule.effect === "require_approval",
    );
  let askingRules = asking(matchingRules);
  if (askingRules.length === 0 && input.toolName === "paid_request")
    askingRules = asking(matchingRules.filter((rule) => !rule.forBot));
  if (askingRules.length > 0) {
    return {
      decision: "ask",
      source: "require_approval",
      matchingRules,
      decisiveRules: askingRules,
    };
  }
  return { decision: "allow", source: "always_allow", matchingRules, decisiveRules: [] };
}

export function resolveActionApproval(input: {
  toolName: string;
  connectorKind?: string;
  readOnly?: boolean;
  rules: ActionApprovalRule[];
}): "ask" | "allow" | "deny" {
  return resolveActionApprovalDetail(input).decision;
}

/**
 * The actions a batch call runs, where `shape` says the call names each one at
 * `args[items][i][action]`. `complete` is false when an entry names no action, or the call lists
 * none: nothing can show what it does, so the call must ask.
 */
export function batchActions(
  shape: { items: string; action: string; acceptsSingle?: boolean; approvalScope?: unknown },
  args: unknown,
): { actions: string[]; complete: boolean } {
  const value =
    args && typeof args === "object" ? (args as Record<string, unknown>)[shape.items] : undefined;
  const items = Array.isArray(value) ? value : shape.acceptsSingle ? [value] : [];
  const actions = new Set<string>();
  let complete = items.length > 0;
  for (const item of items) {
    const action =
      item && typeof item === "object"
        ? (item as Record<string, unknown>)[shape.action]
        : undefined;
    if (typeof action === "string" && action.trim())
      actions.add(shape.approvalScope ? action : action.trim());
    else complete = false;
  }
  return { actions: [...actions], complete };
}

/**
 * Rules for every action one call runs. The strictest action decides, so one allowed action never
 * carries the rest of a batch, and the batch is allowed by rule only when each action is. `wrapper`
 * can block every batch, and may also preserve a rule that requires the user's approval.
 */
export function resolveActionApprovalForTools(input: {
  viaConnector?: boolean;
  tools: ReadonlyArray<{
    name: string;
    aliases?: readonly string[];
    connectorKind?: string;
    readOnly?: boolean;
    vettedRead?: boolean;
    connectionId?: string;
    connectionRevision?: number;
  }>;
  wrapper?: {
    name: string;
    aliases?: readonly string[];
    connectorKind?: string;
    forceAsk?: boolean;
  };
  site?: string;
  commands?: readonly string[];
  consequentialCommands?: readonly string[];
  commandsAllowStanding?: boolean;
  rules: ActionApprovalRule[];
}): ActionApprovalResolved {
  const resolve = (tool: (typeof input.tools)[number]) =>
    resolveActionApprovalDetail({
      toolName: tool.name,
      viaConnector: input.viaConnector,
      toolAliases: tool.aliases,
      connectorKind: tool.connectorKind,
      readOnly: tool.readOnly,
      vettedRead: tool.vettedRead,
      connectionId: tool.connectionId,
      connectionRevision: tool.connectionRevision,
      site: input.site,
      commands: input.commands,
      consequentialCommands: input.consequentialCommands,
      commandsAllowStanding: input.commandsAllowStanding,
      rules: input.rules,
    });
  const parts = input.tools.map(resolve);
  const wrapper = input.wrapper ? resolve(input.wrapper) : undefined;
  if (wrapper?.decision === "deny" || (wrapper?.decision === "ask" && input.wrapper?.forceAsk))
    parts.push(wrapper);
  const matchingRules = [...new Set(parts.flatMap((part) => part.matchingRules))];
  const strictest =
    parts.find((part) => part.decision === "deny") ??
    parts.find((part) => part.source === "stale_connection") ??
    parts.find((part) => part.decision === "ask");
  if (strictest) return { ...strictest, matchingRules };
  const allAllowed = parts.length > 0 && parts.every((part) => part.source === "always_allow");
  return {
    decision: "allow",
    source: allAllowed ? "always_allow" : "default",
    matchingRules,
    decisiveRules: [],
  };
}

/** One call as rules see it: the actions it runs, by the names rules match. */
export type ApprovalCall = Omit<Parameters<typeof resolveActionApprovalForTools>[0], "rules">;

/**
 * How much a space asks before acting. `never` runs everything without waiting, `auto` lets the approval model pass what
 * fits the owner's request, and `ask` asks before anything that changes something.
 */
export type ApprovalMode = "never" | "auto" | "ask";

const MODE_PERMISSIVENESS: Record<ApprovalMode, number> = {
  ask: 0,
  auto: 1,
  never: 2,
};

/**
 * Effective approval mode for non-direct runs ("When you're away": routines, webhooks, tickets,
 * messages from others). Never looser than the main mode; inherits `mode` when unset.
 */
export function effectiveAwayMode(
  mode: ApprovalMode,
  awayMode: ApprovalMode | null | undefined,
): ApprovalMode {
  if (!awayMode) return mode;
  return MODE_PERMISSIVENESS[awayMode] <= MODE_PERMISSIVENESS[mode] ? awayMode : mode;
}

/** Parse a stored database string into a valid ApprovalMode, or null. */
export function parseStoredApprovalMode(value: string | null | undefined): ApprovalMode | null {
  return value === "never" || value === "auto" || value === "ask" ? value : null;
}

/** Choices shown for the "When you're away" picker; empty in Ask mode (progressive disclosure). */
export function awayModeChoices(
  mode: ApprovalMode,
  checkerAvailable: boolean,
  currentAwayMode?: ApprovalMode | null,
): ApprovalMode[] {
  if (mode === "ask") return [];
  const includeAuto = checkerAvailable || currentAwayMode === "auto" || mode === "auto";
  if (mode === "auto") return includeAuto ? ["auto", "ask"] : ["ask"];
  return ["never", ...(includeAuto ? (["auto"] as const) : []), "ask"];
}

/**
 * Next "When you're away" mode when the user changes their main `Mode` in settings.
 * Switching from Ask or Auto to Never ask keeps the user's stricter away mode so background
 * routines and external triggers don't silently turn off approvals.
 */
export function nextAwayModeForModeChange(
  previousMode: ApprovalMode,
  previousAwayMode: ApprovalMode | null | undefined,
  nextMode: ApprovalMode,
  checkerAvailable: boolean,
): ApprovalMode {
  if (nextMode === "ask") return "ask";
  if (nextMode === "auto") return effectiveAwayMode("auto", previousAwayMode);
  const current = effectiveAwayMode(previousMode, previousAwayMode);
  if (previousMode !== "never" && current !== "never") return current;
  return checkerAvailable ? "auto" : "ask";
}

/** The mode a stored preference means. Skipping approvals is Never ask, an enabled review is Auto. */
export function approvalModeFromPreference(
  preference: {
    enabled: boolean;
    skipApprovals: boolean;
    awayMode?: ApprovalMode | null;
  },
  options?: { direct?: boolean },
): ApprovalMode {
  const directMode: ApprovalMode = preference.skipApprovals
    ? "never"
    : preference.enabled
      ? "auto"
      : "ask";
  if (options?.direct === false) {
    return effectiveAwayMode(directMode, preference.awayMode);
  }
  return directMode;
}

export function approvalPreferenceFromMode(mode: ApprovalMode): {
  enabled: boolean;
  skipApprovals: boolean;
} {
  return { enabled: mode === "auto", skipApprovals: mode === "never" };
}

export type AutoReviewJudgeDecision = "pass" | "ask" | "error";

/**
 * The gate after rule resolution: the approval mode alone decides whether a call asks. A block
 * refuses in every mode. Never ask runs everything else without waiting (the spending limit still
 * applies), except a call needing fresh approval after the connection changed. A purchase or an
 * approval a person must give asks in Ask and Auto, and no allow rule or review passes it.
 * Otherwise an ask rule asks, and anything that would ask goes to the approval model in Auto,
 * falling back to asking when no model is set up.
 */
export function planActionGate(input: {
  resolved: ActionApprovalResolved;
  mode: ApprovalMode;
  /** Needs a person whatever the rules say (payments, saved card/login fills, policy changes, MCP resume). */
  mandatory?: boolean;
  consequential: boolean;
  checkerConfigured: boolean;
  /** A click that completes a purchase: a person approves it each time in Ask and Auto. */
  purchase?: boolean;
}): "ask" | "allow" | "judge" | "deny" {
  if (input.resolved.decision === "deny") return "deny";
  if (input.mode === "never")
    return input.resolved.source === "stale_connection" ? "deny" : "allow";
  if (input.purchase || input.mandatory) return "ask";
  if (input.resolved.decision === "ask") return "ask";
  if (input.resolved.source === "always_allow") return "allow";
  if (!input.consequential) return "allow";
  return input.mode === "auto" && input.checkerConfigured ? "judge" : "ask";
}

/** Map a judge outcome onto ask/allow. Errors fail closed on consequential tools. */
export function applyJudgeDecision(input: {
  decision: AutoReviewJudgeDecision;
  consequential: boolean;
}): "ask" | "allow" {
  if (input.decision === "pass") return "allow";
  if (input.decision === "ask") return "ask";
  return input.consequential ? "ask" : "allow";
}

/**
 * The Markdown characters an approval card title escapes in the names it shows, as a regular
 * expression character class. Web renders the title as Markdown; plain-text surfaces unescape them.
 */
export const CARD_TITLE_ESCAPED_CHARACTERS = "[\\\\`*_[\\]<>~|]";

/**
 * The answers an approval card offers in the menu beside its title rather than as buttons: a
 * routine or email's standing approval, and every site on a fetch.
 */
export function approvalMenuAnswers(block: {
  routineUpdate?: unknown;
  emailEnvelope?: unknown;
  anySite?: boolean;
  actions?: Array<{ id: string }>;
}): string[] {
  if (!block.actions?.some((action) => action.id === "always")) return [];
  return [
    ...(block.routineUpdate || block.emailEnvelope ? ["always"] : []),
    ...(block.anySite ? [ALLOW_ANY_SITE_ANSWER] : []),
  ];
}

export function isApprovalAskBlock(block: {
  kind: string;
  approvalEffectId?: string;
  actions?: Array<{ id: string; label: string }>;
}): boolean {
  if (block.kind !== "ask" || !block.approvalEffectId || !block.actions?.length) return false;
  const actionIds = new Set(block.actions.map((action) => action.id));
  return (
    actionIds.has("allow") &&
    actionIds.has("deny") &&
    [...actionIds].every((id) => id === "allow" || id === "always" || id === "deny")
  );
}

/**
 * A payment receipt's page lines, leaving out any the page named like one of the card's own rows
 * (`labels`, as the app words them), so merchant text never reads as the card's.
 */
export function receiptItems<Item extends { name: string }>(
  items: readonly Item[],
  labels: readonly string[],
): Item[] {
  const own = labels.map((label) => label.trim().toLocaleLowerCase()).filter(Boolean);
  return items.filter((item) => {
    const name = item.name.trim().toLocaleLowerCase();
    // "Total" and "Total due" pose as the card's row; "Totally Oats" doesn't.
    return !own.some(
      (label) => name.startsWith(label) && !/^[\p{L}\p{N}]/u.test(name.slice(label.length)),
    );
  });
}
