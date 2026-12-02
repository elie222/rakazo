import type { ConnectorTool, ToolBatch } from "@rakazo/adapter-kit";
import type { AskReceipt, MessageBlock, RoutineUpdateApproval } from "@rakazo/contracts";
import {
  addressListShape,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  draftBatchEntry,
  emailLine,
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
    const aside = hiddenDraftDetail(draft, args, secrets);
    const detail = [reviewReason, aside].filter((part) => part && part.length > 0).join("\n");
    return {
      kind: "ask",
      approvalEffectId: effectId,
      text: draft.source,
      outgoingDraft: draft,
      detail: detail
        ? truncate(redactSecrets(detail, secrets), MAX_APPROVAL_DETAIL_LENGTH)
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
  const summary = describeApprovalAction(toolName, args, options?.batch, secrets);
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
): string {
  return (
    batchActionNames(args, batch, secrets) ?? readableToolName(redactSecrets(toolName, secrets))
  );
}

function describeApprovalAction(
  toolName: string,
  args: Record<string, unknown>,
  batchShape: ToolBatch | undefined,
  secrets: string[],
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
  const target = webFetchSite(toolName, args) ?? pickScopeLabel(args);
  const action = readableToolName(redactSecrets(toolName, secrets));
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
  const { envelope, passthrough = [] } = descriptor;
  const allowed = new Set(passthrough);
  if (envelope) {
    const inner = args[envelope];
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) return undefined;
    if (
      descriptor.kind !== "email" &&
      Object.keys(args).some((key) => key !== envelope && !allowed.has(key))
    )
      return undefined;
    const draft = previewDraftFields(descriptor, inner as Record<string, unknown>, secrets);
    return draft && OutgoingDraft.safeParse({ ...draft, envelope }).data;
  }
  return previewDraftFields(descriptor, args, secrets);
}

/** Arguments the card does not edit, plus every other action in the same call. */
function hiddenDraftDetail(
  draft: OutgoingDraft,
  args: Record<string, unknown>,
  secrets: string[],
): string | undefined {
  const lines: string[] = [];
  const later: string[] = [];
  let emailArgs = args;
  const batch = draft.batch;
  if (batch) {
    const entry = draftBatchEntry(args, batch);
    if (entry) {
      emailArgs = entry.args;
      const items = args[batch.items];
      if (Array.isArray(items)) {
        for (let index = 0; index < items.length; index += 1) {
          if (index === entry.index) continue;
          const item = items[index];
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const record = item as Record<string, unknown>;
          const action = record[batch.action];
          const nested = record[batch.arguments];
          const nestedArgs =
            nested && typeof nested === "object" && !Array.isArray(nested)
              ? (nested as Record<string, unknown>)
              : {};
          const { first, last } = argumentLines(nestedArgs, secrets);
          const name = readableToolName(typeof action === "string" ? action : "Action");
          lines.push(name, ...first);
          later.push(...last.map((line) => `${name} ${line}`));
        }
      }
    }
  }
  const reviewed = draft.envelope ? emailArgs[draft.envelope] : emailArgs;
  const shown = new Set(
    [draft.keys.to, draft.keys.body, draft.keys.subject, draft.keys.bcc].filter(
      (key): key is string => typeof key === "string",
    ),
  );
  if (reviewed && typeof reviewed === "object" && !Array.isArray(reviewed)) {
    const hidden = Object.fromEntries(
      Object.entries(reviewed as Record<string, unknown>).filter(([key]) => !shown.has(key)),
    );
    const { first, last } = argumentLines(hidden, secrets);
    lines.push(...first);
    later.push(...last);
  }
  const text = [...lines, ...later].filter((line) => line.length > 0).join("\n");
  return text.length > 0 ? text : undefined;
}

function previewDraftFields(
  descriptor: NonNullable<ConnectorTool["outgoingDraft"]>,
  args: Record<string, unknown>,
  secrets: string[],
) {
  const { kind, source, defaults = {}, recipientAlias, bodyAlias, passthrough = [] } = descriptor;
  const keys = { ...descriptor.keys };
  // Both a field and its alias would leave the one the card does not edit stale after Send.
  if (
    kind === "email" &&
    ((recipientAlias &&
      Object.hasOwn(args, keys.to) &&
      Object.hasOwn(args, recipientAlias) &&
      keys.to !== recipientAlias) ||
      (bodyAlias &&
        Object.hasOwn(args, keys.body) &&
        Object.hasOwn(args, bodyAlias) &&
        keys.body !== bodyAlias))
  )
    return undefined;
  if (recipientAlias && !Object.hasOwn(args, keys.to)) keys.to = recipientAlias;
  if (bodyAlias && !Object.hasOwn(args, keys.body) && Object.hasOwn(args, bodyAlias))
    keys.body = bodyAlias;
  const editable = new Set(Object.values(keys));
  const allowed = new Set(passthrough);
  // An email still opens this card. Arguments it cannot edit are listed on the card.
  // A chat message stays strict: anything the card cannot show uses the full approval card.
  if (
    kind !== "email" &&
    Object.entries(args).some(
      ([key, value]) =>
        !editable.has(key) &&
        !allowed.has(key) &&
        (!Object.hasOwn(defaults, key) || value !== defaults[key]),
    )
  )
    return undefined;
  const replying =
    descriptor.reply === true ||
    Boolean(descriptor.replyContext?.id && Object.hasOwn(args, descriptor.replyContext.id));
  const context = replyContextLine(descriptor.replyContext, args);
  const to = Object.hasOwn(args, keys.to) ? emailLine(args[keys.to]) : "";
  const bccKey = keys.bcc;
  const bcc = bccKey && Object.hasOwn(args, bccKey) ? emailLine(args[bccKey]) : "";
  if (to === undefined || bcc === undefined) return undefined;
  const subject = keys.subject
    ? typeof args[keys.subject] === "string"
      ? args[keys.subject]
      : replying
        ? ""
        : undefined
    : undefined;
  const values = {
    kind,
    to,
    ...(bccKey ? { bcc } : {}),
    body: kind === "email" && !Object.hasOwn(args, keys.body) ? "" : args[keys.body],
    ...(typeof subject === "string" ? { subject } : {}),
    ...(replying && kind === "email" ? { reply: true as const } : {}),
  };
  // A redacted preview must never stand in for the exact message the person reviews.
  if (
    (context && context !== redactSecrets(context, secrets)) ||
    Object.values(values).some(
      (value) => typeof value === "string" && value !== redactSecrets(value, secrets),
    )
  )
    return undefined;
  const toList = addressListShape(args[keys.to]);
  const bccList = bccKey ? (addressListShape(args[bccKey]) ?? descriptor.bccList) : undefined;
  return OutgoingDraft.safeParse({
    source,
    keys,
    values,
    ...(toList && toList !== "text" ? { toList } : {}),
    ...(bccList && bccList !== "text" ? { bccList } : {}),
    ...(descriptor.refreshConfirmation ? { refreshConfirmation: true } : {}),
    ...(context ? { context } : {}),
  }).data;
}

function replyContextLine(
  context: { subject?: string; from?: string; id?: string } | undefined,
  args: Record<string, unknown>,
): string | undefined {
  if (!context) return undefined;
  const text = (key: string | undefined) =>
    key && typeof args[key] === "string" ? args[key].trim() : "";
  const quoted = [text(context.from), text(context.subject)].filter(Boolean).join(", ");
  const line = quoted || text(context.id);
  return line ? line.slice(0, 998) : undefined;
}
