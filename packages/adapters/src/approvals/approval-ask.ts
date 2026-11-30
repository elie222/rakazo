import type { ConnectorTool, ToolBatch } from "@rakazo/adapter-kit";
import type { AskReceipt, MessageBlock, RoutineUpdateApproval } from "@rakazo/contracts";
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  draftBatchEntry,
  OutgoingDraft,
  TEAM_CHAT_RULES_MAX_LENGTH,
} from "@rakazo/contracts";
import {
  batchActions,
  CARD_TITLE_ESCAPED_CHARACTERS,
  instructionUpdateDiff,
  messagingProviderName,
  redactSecrets,
  SITE_SENDING_TOOLS,
  sanitizeMessagingLabel,
  sliceWellFormed,
  toolAllowsStandingApproval,
} from "@rakazo/core";
import { urlSite } from "@rakazo/core/egress";
import {
  USER_COMPUTER_SCREEN_TOOLS,
  userComputerAppName,
} from "../computers/host/user-computer-tools.js";

export const MAX_APPROVAL_SUMMARY_LENGTH = 500;
export const MAX_APPROVAL_DETAIL_LENGTH = 4_000;
/** Longer fetch URLs are refused, so an approval card always shows the whole URL it sends. */
export const MAX_FETCH_URL_LENGTH = 2_048;

/** A fleet card built from the resolved request: a title and the lines under it. */
/** `onceOnly`: the card never offers Always allow, as for a purchase. */
/** `receipt`: a payment's order, which apps draw in place of the lines. */
export type FleetCardSummary = {
  title: string;
  lines: string[];
  onceOnly?: boolean;
  receipt?: AskReceipt;
  /** The routine preview's values, with secrets already redacted. */
  routineUpdate?: RoutineUpdateApproval;
};

/**
 * The child instruction card shows the whole new text, so its detail holds the longest
 * instructions plus the two length lines above them. A child settings card holds the longest
 * team chat rules beside its other lines.
 */
export function approvalDetailLength(toolName: string): number {
  if (toolName === "set_child_instructions")
    return BOT_INSTRUCTIONS_MAX_LENGTH + MAX_APPROVAL_SUMMARY_LENGTH;
  if (toolName === "update_bot") return TEAM_CHAT_RULES_MAX_LENGTH + MAX_APPROVAL_DETAIL_LENGTH;
  return MAX_APPROVAL_DETAIL_LENGTH;
}

function redactReceipt(receipt: AskReceipt, secrets: string[]): AskReceipt {
  const clean = (text: string) => redactSecrets(text, secrets);
  return {
    ...receipt,
    ...(receipt.button ? { button: clean(receipt.button) } : {}),
    items: receipt.items.map((item) => ({ name: clean(item.name), amount: clean(item.amount) })),
    ...(receipt.amount ? { amount: clean(receipt.amount) } : {}),
    ...(receipt.total ? { total: clean(receipt.total) } : {}),
  };
}

export type ApprovalCardOptions = {
  reviewReason?: string;
  summary?: FleetCardSummary;
  batch?: ToolBatch;
  /** The connector's name as its owner gave it, for a tool named `mcp__<slug>__<tool>`. */
  connectorName?: string;
  /** The approval asks every time, so the card never offers Always allow. */
  onceOnly?: boolean;
  outgoingDraft?: ConnectorTool["outgoingDraft"];
  allowOutgoingDraft?: boolean;
};

export function buildApprovalAskBlock(
  effectId: string,
  toolName: string,
  args: Record<string, unknown>,
  secrets: string[],
  options?: ApprovalCardOptions,
): MessageBlock {
  const onceOnly = !toolAllowsStandingApproval(toolName) || Boolean(options?.onceOnly);
  const draft = options?.allowOutgoingDraft
    ? outgoingDraftForApproval(options, args, secrets)
    : undefined;
  if (draft) {
    const reviewReason = options?.reviewReason?.trim();
    return {
      kind: "ask",
      approvalEffectId: effectId,
      text: draft.source,
      outgoingDraft: draft,
      detail: reviewReason
        ? truncate(redactSecrets(reviewReason, secrets), MAX_APPROVAL_DETAIL_LENGTH)
        : undefined,
      status: "pending",
      actions: [
        { id: "allow", label: "Send" },
        { id: "deny", label: "Discard" },
      ],
    };
  }
  if (options?.summary) {
    // Built from what was resolved before the effect was recorded, not from what the model typed.
    // The review reason leads, so the approver still sees why the call was held. It is redacted
    // like every other card text, bounded like the title, and draws on the same length budget
    // as the lines: a reason on top of a near-limit summary cuts the lines' tail only as far as
    // the reason is long, never more, and no reason can push the detail past the limit.
    const { routineUpdate } = options.summary;
    const reason =
      routineUpdate && options.reviewReason?.trim()
        ? truncate(redactSecrets(options.reviewReason.trim(), secrets), MAX_APPROVAL_SUMMARY_LENGTH)
        : undefined;
    const lines = truncate(
      redactSecrets(options.summary.lines.join("\n"), secrets),
      reason
        ? Math.max(0, approvalDetailLength(toolName) - reason.length - 2)
        : approvalDetailLength(toolName),
    );
    return {
      kind: "ask",
      approvalEffectId: effectId,
      text: truncate(redactSecrets(options.summary.title, secrets), MAX_APPROVAL_SUMMARY_LENGTH),
      detail: reason ? `${reason}\n${lines}` : lines,
      detailFormat: toolName === "set_child_instructions" ? "code" : "text",
      ...(routineUpdate
        ? { routineUpdate: { changes: routineUpdate.changes, ...(reason ? { reason } : {}) } }
        : {}),
      ...(options.summary.receipt
        ? { receipt: redactReceipt(options.summary.receipt, secrets) }
        : {}),
      status: "pending",
      actions:
        onceOnly || options.summary.onceOnly
          ? [
              // Approving a child bot's instruction replacement applies it at once, so the
              // button names the action instead of a generic allow.
              {
                id: "allow",
                label: toolName === "set_child_instructions" ? "Apply now" : "Allow once",
              },
              { id: "deny", label: "Deny" },
            ]
          : [
              { id: "allow", label: "Allow once" },
              { id: "always", label: "Always allow this tool" },
              { id: "deny", label: "Deny" },
            ],
    };
  }
  if (toolName === "respond_agent_connection") {
    const name = sanitizeMessagingLabel(String(args.requester_name ?? "agent")).replace(
      new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g"),
      "\\$&",
    );
    return {
      kind: "ask",
      approvalEffectId: effectId,
      text: redactSecrets(
        `${args.accept === true ? "Approve" : "Decline"} connection with “${name}”?`,
        secrets,
      ),
      detail: redactSecrets(
        `${messagingProviderName(String(args.requester_provider ?? ""))}: ${String(args.requester_address ?? "").replace(/[\r\n]/g, " ")}`,
        secrets,
      ),
      detailFormat: "text",
      status: "pending",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "deny", label: "Deny" },
      ],
    };
  }
  // Only an instruction change held for approval carries the text it replaces.
  if (toolName === "update_bot" && typeof args.previousInstructions === "string") {
    const before = redactSecrets(String(args.previousInstructions ?? ""), secrets);
    const after = redactSecrets(String(args.instructions ?? ""), secrets);
    const reason = redactSecrets(String(args.reason), secrets);
    return {
      kind: "ask",
      approvalEffectId: effectId,
      text: "Update instructions?",
      detail: instructionUpdateDiff(before, after),
      instructionUpdate: {
        botId: String(args.botId ?? ""),
        before,
        after,
        reason,
      },
      detailFormat: "code",
      status: "pending",
      actions: [
        { id: "allow", label: "Apply" },
        { id: "deny", label: "Dismiss" },
      ],
    };
  }
  if (USER_COMPUTER_SCREEN_TOOLS.has(toolName)) {
    const app = userComputerAppName(args.app).replace(
      new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g"),
      "\\$&",
    );
    const steps = Array.isArray(args.actions) ? args.actions.map(screenActionLine) : [];
    return {
      kind: "ask",
      approvalEffectId: effectId,
      text: `Use ${app || "an app"} on your computer?`,
      ...(steps.length
        ? {
            detail: truncate(redactSecrets(steps.join("\n"), secrets), MAX_APPROVAL_DETAIL_LENGTH),
            detailFormat: "code" as const,
          }
        : {}),
      status: "pending",
      actions: [
        { id: "allow", label: "Allow in this space" },
        { id: "deny", label: "Deny" },
      ],
    };
  }
  if (toolName === "user_computer_shell") {
    const cwd = typeof args.cwd === "string" && args.cwd.trim() ? `cd ${args.cwd.trim()}\n` : "";
    return {
      kind: "ask",
      approvalEffectId: effectId,
      text: "Run on your computer?",
      detail: truncate(
        redactSecrets(`${cwd}${String(args.command ?? "")}`, secrets),
        MAX_APPROVAL_DETAIL_LENGTH,
      ),
      detailFormat: "code",
      status: "pending",
      actions: [
        { id: "allow", label: "Allow in this space" },
        { id: "deny", label: "Deny" },
      ],
    };
  }
  const fetchSite = webFetchSite(toolName, args);
  const summary = describeApprovalAction(
    toolName,
    args,
    options?.batch,
    secrets,
    options?.connectorName,
  );
  const detail = formatApprovalDetail(
    toolName,
    args,
    options?.reviewReason,
    options?.batch,
    secrets,
  );
  const safeDetail = detail ? redactSecrets(detail, secrets) : undefined;
  return {
    kind: "ask",
    approvalEffectId: effectId,
    text: truncate(
      redactSecrets(toolName === "create_space" ? `${summary}?` : `Allow ${summary}?`, secrets),
      MAX_APPROVAL_SUMMARY_LENGTH,
    ),
    detail: safeDetail ? truncate(safeDetail, MAX_APPROVAL_DETAIL_LENGTH) : undefined,
    ...(fetchSite ? { site: fetchSite } : {}),
    status: "pending",
    actions:
      toolName === "create_space"
        ? [
            { id: "allow", label: "Create space", outcome: "created" },
            { id: "deny", label: "Cancel", outcome: "cancelled" },
          ]
        : onceOnly
          ? [
              { id: "allow", label: "Allow once" },
              { id: "deny", label: "Deny" },
            ]
          : [
              { id: "allow", label: "Allow once" },
              {
                id: "always",
                label: fetchSite ? `Always allow ${fetchSite}` : "Always allow this tool",
              },
              { id: "deny", label: "Deny" },
            ],
  };
}

function webFetchSite(toolName: string, args: Record<string, unknown>): string | undefined {
  return SITE_SENDING_TOOLS.has(toolName) && typeof args.url === "string"
    ? urlSite(args.url)
    : undefined;
}

/** A batch is named by the actions it runs; "…" stands for an entry that names none. */
function batchActionNames(
  args: Record<string, unknown>,
  batchShape: ToolBatch | undefined,
  secrets: string[],
): string | undefined {
  const batch = batchShape && batchActions(batchShape, args);
  if (!batch?.actions.length) return undefined;
  return [
    ...batch.actions.map((action) => readableToolName(redactSecrets(action, secrets))),
    ...(batch.complete ? [] : ["…"]),
  ].join(", ");
}

/**
 * What an approval is for, in words and without its arguments, for an alert that leaves the card:
 * a batch call's actions, otherwise the tool itself.
 */
export function approvalActionName(
  toolName: string,
  args: Record<string, unknown>,
  batch: ToolBatch | undefined,
  secrets: string[],
  connectorName?: string,
): string {
  return (
    batchActionNames(args, batch, secrets) ??
    connectorApprovalAction(toolName, connectorName, args, secrets, false)?.text ??
    readableToolName(redactSecrets(toolName, secrets))
  );
}

const CONNECTOR_TOOL = /^mcp__(.+?)__(.+)$/;
/** An id on its own, or as the tail of a name (`integration-3d2438f4`), means nothing to the reader. */
const ID_ONLY =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,}|\d{6,})$/i;
const READ_WORDS = new Set([
  "get",
  "list",
  "search",
  "read",
  "find",
  "fetch",
  "show",
  "count",
  "check",
  "view",
  "describe",
  "lookup",
]);
/** A read-looking name with one of these after it (`getOrCreate`) still changes something. */
const CHANGING_WORDS = new Set([
  "create",
  "update",
  "delete",
  "remove",
  "send",
  "post",
  "write",
  "set",
  "add",
  "edit",
  "move",
  "run",
  "execute",
  "reset",
  "clear",
  "drop",
  "cancel",
  "submit",
  "pay",
  "upload",
  "import",
  "merge",
  "close",
  "archive",
  "assign",
  "transfer",
  "deploy",
  "trigger",
  "make",
  "save",
]);

/** A name without the characters a card title would read as its own syntax. */
function titleWords(text: string, secrets: string[], limit: number): string {
  const flat = redactSecrets(text, secrets)
    .replace(/[:?→(),…"\\]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > limit ? `${sliceWellFormed(flat, limit).trimEnd()}…` : flat;
}

/** A path member without its id: `integration-3d2438f4` reads `integration`, a bare id reads nothing. */
function withoutId(member: string): string {
  if (ID_ONLY.test(member)) return "";
  const suffix = /[-_.]?[0-9a-f]{8}$/i.exec(member);
  const stripped = suffix && /\d/.test(suffix[0]) ? member.slice(0, -suffix[0].length) : member;
  return /^integration$/i.test(stripped) ? "" : stripped;
}

/** One entry of a `call` tool's `calls`, named by its path (`tools.crm.searchTickets`). */
function callTargetName(entry: unknown, secrets: string[]): { text: string; changes: boolean } {
  const path =
    entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string"
      ? (entry as { path: string }).path
      : "";
  const members = path
    .replace(/\[/g, ".")
    .replace(/[\]"'\\]/g, "")
    .split(".")
    .map((member) => withoutId(member.trim()))
    .filter(Boolean)
    .filter((member, index) => index > 0 || member !== "tools");
  const leaf = members.at(-1);
  if (!leaf) return { text: "call tool", changes: true };
  const name = readableToolName(redactSecrets(leaf, secrets)).toLowerCase();
  const app = members.length > 1 ? readableToolName(members[0] ?? "").toLowerCase() : "";
  const [verb, ...rest] = name.split(" ");
  return {
    text: titleWords(app && !name.startsWith(app) ? `${app} ${name}` : name, secrets, 30),
    changes: !(READ_WORDS.has(verb ?? "") && !rest.some((word) => CHANGING_WORDS.has(word))),
  };
}

/**
 * A connector tool's approval, as the connector's name and what the call does. A tool is named
 * `mcp__<slug>__<tool>` and its slug can be an internal id (`integration-3d2438f4`), so the
 * connector is named as its owner named it. `names` is set for a runner (`execute` with code,
 * `call` with calls), whose action is its code or the tools it calls rather than its own name.
 */
function connectorApprovalAction(
  toolName: string,
  connectorName: string | undefined,
  args: Record<string, unknown>,
  secrets: string[],
  escapeMarkdown: boolean,
): { text: string; names: boolean } | undefined {
  const named = CONNECTOR_TOOL.exec(redactSecrets(toolName, secrets));
  if (!named?.[1] || !named[2]) return undefined;
  const slug = named[1];
  const own = named[2].toLowerCase().startsWith(`${slug.toLowerCase()}_`)
    ? named[2].slice(slug.length + 1)
    : named[2];
  const connector =
    titleWords(connectorName ?? "", secrets, 40) ||
    titleWords(readableToolName(slug.replace(/[-_]?[0-9a-f]{8}$/i, "")), secrets, 40) ||
    "Integration";
  let action: string;
  let names = true;
  const calls = args.calls;
  if (/^execute$/i.test(own) && typeof args.code === "string") {
    action = "run code";
  } else if (
    /^call$/i.test(own) &&
    (Array.isArray(calls) ? calls.length > 0 : typeof calls === "object" && calls !== null)
  ) {
    // Calls that change something go first, so one never hides behind "+N" in the title.
    const targets = (Array.isArray(calls) ? calls : [calls])
      .map((entry) => callTargetName(entry, secrets))
      .sort((a, b) => Number(b.changes) - Number(a.changes));
    action =
      targets
        .slice(0, 2)
        .map((target) => target.text)
        .join(" + ") + (targets.length > 2 ? ` +${targets.length - 2}` : "");
  } else {
    names = false;
    action = titleWords(readableToolName(own).toLowerCase(), secrets, 40);
  }
  const mark = (text: string) =>
    escapeMarkdown ? text.replace(new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g"), "\\$&") : text;
  return { text: `${mark(connector)}: ${mark(action)}`, names };
}

function describeApprovalAction(
  toolName: string,
  args: Record<string, unknown>,
  batchShape: ToolBatch | undefined,
  secrets: string[],
  connectorName?: string,
): string {
  const batchName = batchActionNames(args, batchShape, secrets);
  if (batchName) return batchName;
  if (toolName === "archive_bot") {
    const name = args.confirm_name ?? args.confirmName;
    return name ? `Archive bot (${String(name)})` : "Archive bot";
  }
  if (toolName === "create_space") {
    const name = args.name ? String(args.name) : "Untitled";
    return `Create space “${name}”`;
  }
  const connector = connectorApprovalAction(toolName, connectorName, args, secrets, true);
  // A runner's code and calls are already named in its action, so no argument is picked on top.
  const target = connector?.names
    ? undefined
    : (webFetchSite(toolName, args) ?? pickScopeLabel(args));
  const action = connector?.text ?? readableToolName(redactSecrets(toolName, secrets));
  return target ? `${action} → ${target}` : action;
}

function formatApprovalDetail(
  toolName: string,
  args: Record<string, unknown>,
  reviewReason: string | undefined,
  batch: ToolBatch | undefined,
  secrets: string[],
): string | undefined {
  const lines: string[] = [];
  if (reviewReason?.trim()) {
    lines.push(reviewReason.trim().replace(/\u2014|\u2013/g, "-"));
  }
  if (toolName === "create_space") {
    lines.push(
      "Bots, groups, chats, files, memory, and integrations in this space stay separate from other spaces.",
    );
  }
  // A fetch carries data in its path and query, so the card shows the whole URL.
  const shown = (values: Record<string, unknown>) =>
    argumentLines(
      redactLeaves(values, secrets) as Record<string, unknown>,
      secrets,
      SITE_SENDING_TOOLS.has(toolName) ? ["url", "method", "body"] : undefined,
    );
  const items = batch ? args[batch.items] : undefined;
  if (batch && Array.isArray(items)) {
    // An entry repeated back to back with the same action and arguments is shown once, with how
    // many times it runs; entries are compared as sent, since two raw names can read the same.
    const entries: Array<{
      key: string;
      name: string;
      args: Record<string, unknown>;
      runs: number;
    }> = [];
    for (const item of items) {
      const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const action = entry[batch.action];
      const raw = typeof action === "string" ? action.trim() : "";
      const entryArgs = objectArguments(entry[batch.arguments]);
      // The raw entry, as sent: arguments that cannot be shown all read as none.
      const key = JSON.stringify(item) ?? "";
      const previous = entries.at(-1);
      if (previous?.key === key) previous.runs++;
      else
        entries.push({
          key,
          name: raw ? readableToolName(redactSecrets(raw, secrets)) : "…",
          args: entryArgs,
          runs: 1,
        });
    }
    // The title already names a lone named action that runs once, so its arguments need no heading.
    // An unnamed entry keeps its "…" heading, so the card shows the action is unknown.
    const single = entries.length === 1 && entries[0]?.runs === 1 && entries[0].name !== "…";
    // Every action and its destinations first, then each action's long text.
    const groups: string[] = [];
    const later: string[] = [];
    for (const { name, args: entryArgs, runs } of entries) {
      const { first, last } = shown(entryArgs);
      if (single) {
        lines.push(...first, ...last);
        continue;
      }
      const heading = runs > 1 ? `${name} ×${runs}` : name;
      groups.push([heading, ...first].join("\n"));
      if (last.length) later.push([heading, ...last].join("\n"));
    }
    if (groups.length) lines.push([...groups, ...later].join("\n\n"));
  } else {
    const { first, last } = shown(args);
    lines.push(...first, ...last);
  }
  if (lines.length === 0) return undefined;
  return lines.join("\n");
}

/** Longer text goes below the short values, so recipients and places always come first. */
const SHORT_ARGUMENT_LENGTH = 200;

/**
 * Every argument as a `key: value` line, since any one may name who or where a call reaches.
 * `first` holds short values in their order, then long lists and objects; `last` holds long text
 * such as a message body, which the card's length limit cuts first.
 */
function argumentLines(
  values: Record<string, unknown>,
  secrets: string[],
  keys = Object.keys(values),
): { first: string[]; last: string[] } {
  const short: string[] = [];
  const structured: string[] = [];
  const last: string[] = [];
  for (const key of keys) {
    const value = values[key];
    const text = argumentText(value);
    if (!text) continue;
    // A key is redacted only as shown, so values are still read by their real keys.
    const line = `${readableArgumentName(redactSecrets(key, secrets))}: ${text}`;
    if (text.length <= SHORT_ARGUMENT_LENGTH) short.push(line);
    else (typeof value === "string" ? last : structured).push(line);
  }
  return { first: [...short, ...structured], last };
}

function argumentText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value) && value.every((item) => item === null || typeof item !== "object"))
    return value.map(String).join(", ");
  return JSON.stringify(value) ?? "";
}

/**
 * A tool or action name as words, since the card is read by people who never see tool names:
 * `GMAIL_FETCH_EMAILS` reads "Gmail fetch emails" and `createIssue` reads "Create issue".
 */
export function readableToolName(name: string): string {
  const words = name
    // A connected server's tools carry our `mcp__` namespace, which means nothing to the reader.
    .replace(/^mcp__/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_.-]+/)
    .filter(Boolean);
  if (words.length === 0) return name;
  const text = words.join(" ").toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const UPPERCASE_ARGUMENT_WORDS = new Set(["id", "ids", "url", "urls"]);

/** An argument name as words: `max_results` reads "Max results". */
function readableArgumentName(key: string): string {
  return readableToolName(key)
    .split(" ")
    .map((word) => (UPPERCASE_ARGUMENT_WORDS.has(word.toLowerCase()) ? word.toUpperCase() : word))
    .join(" ");
}

/** Redacts every string inside a value, since JSON escaping could hide a secret from the card. */
function redactLeaves(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactLeaves(item, secrets));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactLeaves(item, secrets)]),
    );
  return value;
}

/** A batch entry's arguments, as an object or a JSON string. */
function objectArguments(value: unknown): Record<string, unknown> {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function pickScopeLabel(args: Record<string, unknown>): string | undefined {
  for (const key of ["to", "title", "collection", "subject", "amount"]) {
    const value = args[key];
    if (value != null && value !== "") return String(value);
  }
  return undefined;
}

export function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${sliceWellFormed(value, maxLength)}…` : value;
}

function screenActionLine(value: unknown): string {
  const action = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const at =
    action.element !== undefined
      ? ` [${String(action.element)}]`
      : action.x !== undefined
        ? ` ${String(action.x)},${String(action.y)}`
        : "";
  switch (action.kind) {
    case "type":
      return `type ${JSON.stringify(String(action.text ?? ""))}${at}`;
    case "set":
      return `set${at} to ${JSON.stringify(String(action.value ?? ""))}`;
    case "key":
      return `key ${[...(Array.isArray(action.modifiers) ? action.modifiers : []), action.key].join("+")}`;
    case "scroll":
      return `scroll ${String(action.direction ?? "")}${at}`;
    case "menu":
      return `menu ${(Array.isArray(action.path) ? action.path : []).join(" > ")}`;
    case "wait":
      return `wait ${String(action.ms ?? 0)}ms`;
    default:
      return `${String(action.kind ?? "action")}${at}`;
  }
}

function outgoingDraftForApproval(
  options: { outgoingDraft?: ConnectorTool["outgoingDraft"]; batch?: ToolBatch },
  args: Record<string, unknown>,
  secrets: string[],
) {
  if (options.outgoingDraft) return previewOutgoingDraft(options.outgoingDraft, args, secrets);
  const batch = options.batch;
  if (!batch?.outgoingDrafts) return undefined;
  const { items, action, arguments: argumentKey } = batch;
  for (const [operation, descriptor] of Object.entries(batch.outgoingDrafts)) {
    const path = { items, action, arguments: argumentKey, operation };
    const entry = draftBatchEntry(args, path);
    if (entry) {
      const draft = previewOutgoingDraft(descriptor, entry.args, secrets);
      return draft && { ...draft, batch: path };
    }
  }
  return undefined;
}

function previewOutgoingDraft(
  descriptor: NonNullable<ConnectorTool["outgoingDraft"]>,
  args: Record<string, unknown>,
  secrets: string[],
) {
  const { kind, source, defaults = {}, recipientAlias } = descriptor;
  const keys =
    recipientAlias && !Object.hasOwn(args, descriptor.keys.to)
      ? { ...descriptor.keys, to: recipientAlias }
      : descriptor.keys;
  const editable = new Set(Object.values(keys));
  // Attachments, extra recipients, formatting and other options stay on the full approval card.
  if (
    Object.entries(args).some(
      ([key, value]) =>
        !editable.has(key) && (!Object.hasOwn(defaults, key) || value !== defaults[key]),
    )
  )
    return undefined;
  const values = {
    kind,
    to: args[keys.to],
    body: kind === "email" && !Object.hasOwn(args, keys.body) ? "" : args[keys.body],
    ...(keys.subject ? { subject: args[keys.subject] } : {}),
  };
  // A redacted preview must never stand in for the exact message the person reviews.
  if (
    Object.values(values).some(
      (value) => typeof value === "string" && value !== redactSecrets(value, secrets),
    )
  )
    return undefined;
  return OutgoingDraft.safeParse({ source, keys, values }).data;
}
