import type {
  ConnectorCall,
  ConnectorTool,
  OutgoingDraftDescriptor,
  ToolBatch,
} from "@rakazo/adapter-kit";
import type { AskReceipt, MessageBlock, RoutineUpdateApproval } from "@rakazo/contracts";
import {
  ALWAYS_ALLOW_BATCH_LABEL,
  ALWAYS_ALLOW_COMMANDS_LABEL,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  draftBatchEntry,
  isValidOutgoingDraftValues,
  OutgoingDraft,
  TEAM_CHAT_RULES_MAX_LENGTH,
} from "@rakazo/contracts";
import {
  batchActions,
  CARD_TITLE_ESCAPED_CHARACTERS,
  connectionToolActionLabel,
  formatFileSize,
  instructionUpdateDiff,
  markHiddenCharacters,
  messagingProviderName,
  redactSecrets,
  SITE_SENDING_TOOLS,
  sanitizeMessagingLabel,
  sliceWellFormed,
  toolAllowsStandingApproval,
} from "@rakazo/core";
import { urlSite } from "@rakazo/core/egress";
import type { CallFile } from "../computers/read-computer-files.js";
import { unscopedConnectorToolName } from "../integrations/connector-tool-name.js";
import {
  BOT_EMAIL_SEND_RECIPIENTS_MAX,
  BOT_EMAIL_SUBJECT_MAX_CHARS,
} from "../providers/mail/bot/index.js";

export const MAX_APPROVAL_SUMMARY_LENGTH = 500;
export const MAX_APPROVAL_DETAIL_LENGTH = 4_000;
/** The part of the detail that the lines of a call's files share. */
const MAX_FILE_LINES_LENGTH = 3_200;
/** Room in a file's line for its type, its size and the "changed" mark. */
const FILE_FACTS_LENGTH = 40;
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
  emailPreview?: { blocked: string[]; to: string[]; cc: string[]; subject: string; text: string };
  reviewReason?: string;
  summary?: FleetCardSummary;
  batch?: ToolBatch;
  /** The approval asks every time, so the card never offers Always allow. */
  onceOnly?: boolean;
  /** Consequential shell command keys eligible for a narrow `matchKind: "command"` rule. */
  shellCommands?: string[];
  outgoingDraft?: ConnectorTool["outgoingDraft"];
  allowOutgoingDraft?: boolean;
  connectorCall?: ConnectorCall;
  /** The files from the bot's computer the call sends. */
  files?: CallFile[];
};

// A typed `\u{` shows its backslash as a marker too, so input cannot pass for a marked character.
const markCardText = (text: string) => markHiddenCharacters(text.replace(/\\(?=u\{)/g, "\\u{5c}"));

/** The card a person reads. Only its title and detail are marked, never the arguments that run. */
export function buildApprovalAskBlock(...input: Parameters<typeof approvalAskBlock>): MessageBlock {
  const block = approvalAskBlock(...input);
  return {
    ...block,
    text: markCardText(block.text),
    detail: block.detail && markCardText(block.detail),
  };
}

function approvalAskBlock(
  effectId: string,
  toolName: string,
  args: Record<string, unknown>,
  secrets: string[],
  options?: ApprovalCardOptions,
): Extract<MessageBlock, { kind: "ask" }> {
  const onceOnly = !toolAllowsStandingApproval(toolName) || Boolean(options?.onceOnly);
  if (toolName === "send_email" && options?.emailPreview) {
    const { blocked, to, cc, subject, text } = options.emailPreview;
    const draft = options.allowOutgoingDraft
      ? previewOutgoingDraft(SEND_EMAIL_OUTGOING_DRAFT, args, secrets, { subjectFallback: subject })
      : undefined;
    if (draft) {
      const reviewReason = options.reviewReason?.trim();
      return {
        kind: "ask",
        approvalEffectId: effectId,
        text: draft.source,
        outgoingDraft: draft,
        emailRecipients: blocked,
        detail: reviewReason
          ? truncate(redactSecrets(reviewReason, secrets), MAX_APPROVAL_DETAIL_LENGTH)
          : undefined,
        status: "pending",
        actions: [
          { id: "allow", label: "Send" },
          ...(onceOnly ? [] : [{ id: "always", label: "Allow recipients for this bot" }]),
          { id: "deny", label: "Discard" },
        ],
      };
    }
    return {
      kind: "ask",
      approvalEffectId: effectId,
      status: "pending",
      emailRecipients: blocked,
      emailEnvelope: { to, cc },
      text: `Send email to ${to.join(", ")}${cc.length ? ` (Cc: ${cc.join(", ")})` : ""}?`.replace(
        new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g"),
        "\\$&",
      ),
      detailFormat: "text",
      detail: `${subject}\n\n${text}`,
      actions: [
        { id: "allow", label: "Allow once" },
        ...(onceOnly ? [] : [{ id: "always", label: "Allow recipients for this bot" }]),
        { id: "deny", label: "Deny" },
      ],
    };
  }
  const sent = options?.files?.length
    ? sentFiles(options.files, options.connectorCall, secrets)
    : undefined;
  const draft =
    options?.allowOutgoingDraft && !sent
      ? outgoingDraftForApproval(toolName, options, args, secrets)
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
        // The label is what a chat's history and export record as the answer.
        { id: "allow", label: draft.values.kind === "post" ? "Post" : "Send" },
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
                label:
                  toolName === "set_child_instructions" || toolName === "suggest_approval_rule"
                    ? "Apply now"
                    : "Allow once",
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
  const fetchSite = webFetchSite(toolName, args);
  const batch = options?.batch;
  const scope = batch?.approvalScope;
  const scopedActions = batch && scope ? batchActions(batch, args).actions : [];
  const scopePreview = scope && [scope.connectionName, ...scopedActions].join("\n");
  const summary = describeApprovalAction(toolName, args, batch, secrets);
  const detail = formatApprovalDetail(
    toolName,
    // The file's own line stands for the path in these.
    sent ? { ...args, ...sent.withoutPaths } : args,
    options?.reviewReason,
    batch,
    secrets,
    scopePreview,
    sent?.lines,
  );
  const safeDetail = detail
    ? truncate(redactSecrets(detail, secrets), MAX_APPROVAL_DETAIL_LENGTH)
    : undefined;
  const fullScopeShown = !scopePreview || safeDetail?.startsWith(scopePreview);
  return {
    kind: "ask",
    approvalEffectId: effectId,
    text: truncate(
      redactSecrets(
        sent?.title ??
          (toolName === "create_space" || (SITE_SENDING_TOOLS.has(toolName) && fetchSite)
            ? `${summary}?`
            : `Allow ${summary}?`),
        secrets,
      ),
      MAX_APPROVAL_SUMMARY_LENGTH,
    ),
    detail: safeDetail,
    ...(sent ? { detailFormat: "text" as const } : {}),
    ...(fetchSite ? { site: fetchSite } : {}),
    // Fetches can ask about many sites, so the owner can stop being asked about any of them. A
    // flag rather than an action, so apps that predate it keep showing the usual card.
    ...(toolName === "web_fetch" && fetchSite && !onceOnly && fullScopeShown
      ? { anySite: true as const }
      : {}),
    status: "pending",
    actions:
      toolName === "create_space"
        ? [
            { id: "allow", label: "Create space", outcome: "created" },
            { id: "deny", label: "Cancel", outcome: "cancelled" },
          ]
        : onceOnly || !fullScopeShown
          ? [
              { id: "allow", label: "Allow once" },
              { id: "deny", label: "Deny" },
            ]
          : [
              { id: "allow", label: "Allow once" },
              {
                id: "always",
                label: fetchSite
                  ? `Always allow ${fetchSite}`
                  : options?.shellCommands?.length === 1
                    ? `Always allow ${options.shellCommands[0]}`
                    : options?.shellCommands && options.shellCommands.length > 1
                      ? ALWAYS_ALLOW_COMMANDS_LABEL
                      : scopedActions.length > 1
                        ? ALWAYS_ALLOW_BATCH_LABEL
                        : "Always allow this tool",
              },
              { id: "deny", label: "Deny" },
            ],
  };
}

/**
 * What a card says of the files a call sends: where they go, then each with its place, type and
 * size. Several files each carry the field they are for.
 */
function sentFiles(files: CallFile[], call: ConnectorCall | undefined, secrets: string[]) {
  const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
  const inTitle = (text: string) =>
    oneLine(text).replace(new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g"), "\\$&");
  const [first] = files;
  const what = files.length === 1 ? inTitle(first!.name) : `${files.length} files`;
  const tool = readableToolName(call?.route?.toolName ?? call?.tool ?? "");
  const app = call?.route?.catalogGroup;
  const fileLines = (labelRoom: number, pathRoom: number) =>
    files.map(({ field, place, name, size, changed }) => {
      const extension = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1];
      const type = extension ? extension.toUpperCase() : "unknown type";
      const label = files.length > 1 ? readableArgumentName(redactSecrets(field, secrets)) : "File";
      // A secret cut in half would no longer be found, so it is hidden first.
      const shown = shortenPath(oneLine(redactSecrets(place, secrets)), pathRoom);
      return `${truncate(oneLine(label), labelRoom)}: ${shown} (${type}, ${formatFileSize(size)}${changed ? ", changed" : ""})`;
    });
  const whole = fileLines(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
  // Never no room, or a call with very many files would show its paths whole.
  const room =
    Math.max(2 * FILE_FACTS_LENGTH, Math.floor(MAX_FILE_LINES_LENGTH / files.length)) -
    FILE_FACTS_LENGTH;
  const labelRoom = Math.floor(room / 4);
  return {
    title: `Send ${what} to ${inTitle(app ?? tool)}?`,
    lines: [
      ...(whole.join("\n").length > MAX_FILE_LINES_LENGTH
        ? fileLines(labelRoom, room - labelRoom)
        : whole),
      ...(app ? [`Tool: ${tool}`] : []),
    ],
    withoutPaths: Object.fromEntries((call?.fileArguments ?? []).map((name) => [name, undefined])),
  };
}

/** Cuts a long path in its middle, keeping its start and its file name, or the end of a long name. */
function shortenPath(path: string, maxLength: number): string {
  if (path.length <= maxLength) return path;
  const name = path.length - path.lastIndexOf("/");
  const end = Math.min(name, Math.floor((maxLength * 2) / 3));
  const tail = path.slice(-end).replace(/^[\uDC00-\uDFFF]/, "");
  return `${sliceWellFormed(path, maxLength - end)}…${tail}`;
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
    ...batch.actions.map((action) =>
      (batchShape?.approvalScope ? connectionToolActionLabel : readableToolName)(
        redactSecrets(action, secrets),
      ),
    ),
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
  if (toolName === "attach_file" && args.screenshot === true) {
    return "sharing a screenshot of the bot's full display in this chat";
  }
  const fetchSite = webFetchSite(toolName, args);
  if (fetchSite) {
    return toolName === "web_fetch" ? `Fetch ${fetchSite}` : `Request ${fetchSite}`;
  }
  const target = pickScopeLabel(args);
  const action = readableToolName(redactSecrets(toolName, secrets));
  return target ? `${action} → ${target}` : action;
}

function formatApprovalDetail(
  toolName: string,
  args: Record<string, unknown>,
  reviewReason: string | undefined,
  batch: ToolBatch | undefined,
  secrets: string[],
  scopePreview?: string,
  fileLines: string[] = [],
): string | undefined {
  const lines: string[] = scopePreview ? [scopePreview] : [];
  if (reviewReason?.trim()) {
    lines.push(reviewReason.trim().replace(/\u2014|\u2013/g, "-"));
  }
  lines.push(...fileLines);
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
      toolName === "attach_file" && args.screenshot === true
        ? ["name", "description"]
        : SITE_SENDING_TOOLS.has(toolName)
          ? ["url", "method", "headers", "body"]
          : undefined,
    );
  const value = batch ? args[batch.items] : undefined;
  const items = Array.isArray(value) ? value : batch?.acceptsSingle ? [value] : undefined;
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
      // Arguments the card cannot parse may still be read by the provider, so they show as written.
      const unparsed = unparsedArguments(item, batch);
      const entryArgs =
        unparsed === undefined
          ? objectArguments(entry[batch.arguments])
          : { "arguments (unreadable)": redactWritten(unparsed, secrets) };
      // The raw entry, as sent: arguments that cannot be shown all read as none.
      const key = JSON.stringify(item) ?? "";
      const previous = entries.at(-1);
      if (previous?.key === key) previous.runs++;
      else
        entries.push({
          key,
          name: raw
            ? batch.approvalScope
              ? connectionToolActionLabel(redactSecrets(raw, secrets))
              : readableToolName(redactSecrets(raw, secrets))
            : "…",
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
      if (scopePreview && runs === 1 && first.length === 0 && last.length === 0) continue;
      if (single) {
        lines.push(...first, ...last);
        continue;
      }
      const heading = runs > 1 ? `${name} ×${runs}` : name;
      groups.push([heading, ...first].join("\n"));
      if (last.length) later.push([heading, ...last].join("\n"));
    }
    if (groups.length) lines.push([...groups, ...later].join("\n\n"));
  } else if (SITE_SENDING_TOOLS.has(toolName) && typeof args.url === "string" && args.url.trim()) {
    const redactedUrl = redactSecrets(args.url, secrets);
    const method =
      typeof args.method === "string" && args.method.trim()
        ? redactSecrets(args.method.trim().toUpperCase(), secrets)
        : undefined;
    lines.push(method ? `${method} ${redactedUrl}` : redactedUrl);
    const rest = argumentLines(redactLeaves(args, secrets) as Record<string, unknown>, secrets, [
      "headers",
      "body",
    ]);
    lines.push(...rest.first, ...rest.last);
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
  const words = unscopedConnectorToolName(name)
    // A connected server's tools carry our `mcp__` namespace, which means nothing to the reader.
    .replace(/^mcp__/, "")
    // An installed app's tools carry `installed__<installId>__`, whose id is no more readable.
    .replace(/^installed__.+?__/, "")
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

/** A number written out as text, such as a coordinate, can be a secret the run keeps hidden. */
export function redactNumber(value: number, secrets: string[]): number | string {
  const text = String(value);
  const clean = redactSecrets(text, secrets);
  return clean === text ? value : clean;
}

/** Redacts every string and number inside a value, since JSON escaping could hide a secret from the card. */
function redactLeaves(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (typeof value === "number") return redactNumber(value, secrets);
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

/**
 * A batch entry, or its arguments, when present but not an object even after parsing: what the
 * provider makes of it is unknown, so the card shows it as written. Undefined when readable or
 * empty.
 */
function unparsedArguments(item: unknown, batch: ToolBatch): unknown {
  if (item == null) return undefined;
  if (typeof item !== "object" || Array.isArray(item)) return item;
  const value = (item as Record<string, unknown>)[batch.arguments];
  if (value == null || (typeof value === "string" && !value.trim())) return undefined;
  if (Array.isArray(value)) return value.length ? value : undefined;
  if (typeof value === "object") return undefined;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return undefined;
    } catch {
      // Not JSON: shown as written.
    }
  }
  return value;
}

/** Unparsed text can hold a secret as written or escaped the way JSON writes it. */
function redactWritten(value: unknown, secrets: string[]): string {
  const forms = secrets.flatMap((secret) => {
    const escaped = JSON.stringify(secret).slice(1, -1);
    return [secret, escaped, escaped.replaceAll("/", "\\/")];
  });
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return redactSecrets(text, [...new Set(forms)]);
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

const SEND_EMAIL_OUTGOING_DRAFT: OutgoingDraftDescriptor = {
  kind: "email",
  source: "Email",
  keys: { to: "to", cc: "cc", subject: "subject", body: "text" },
  preservedKeys: ["inReplyTo", "markdown"],
  limits: {
    requireBody: true,
    maxSubjectLength: BOT_EMAIL_SUBJECT_MAX_CHARS,
    maxRecipients: BOT_EMAIL_SEND_RECIPIENTS_MAX,
  },
};

function outgoingDraftForApproval(
  toolName: string,
  options: { outgoingDraft?: ConnectorTool["outgoingDraft"]; batch?: ToolBatch },
  args: Record<string, unknown>,
  secrets: string[],
) {
  if (options.outgoingDraft) return previewOutgoingDraft(options.outgoingDraft, args, secrets);
  if (toolName === "send_email")
    return previewOutgoingDraft(SEND_EMAIL_OUTGOING_DRAFT, args, secrets);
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

function draftKeys(
  descriptor: NonNullable<ConnectorTool["outgoingDraft"]>,
  args: Record<string, unknown>,
): OutgoingDraft["keys"] {
  if (descriptor.kind === "post") {
    // A new post has no reply key at all, so editing it can never add one.
    const { replyTo, ...keys } = descriptor.keys;
    return replyTo && Object.hasOwn(args, replyTo) ? { ...keys, replyTo } : keys;
  }
  return descriptor.recipientAlias && !Object.hasOwn(args, descriptor.keys.to)
    ? { ...descriptor.keys, to: descriptor.recipientAlias }
    : descriptor.keys;
}

function matchesDefault(expected: string | boolean | readonly [], value: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(value) && value.length === 0;
  return value === expected;
}

function formatEmailRecipientField(raw: unknown): { ok: true; value?: string } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (typeof raw === "string") return { ok: true, value: raw };
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    return { ok: true, value: raw.join(", ") };
  }
  return { ok: false };
}

function previewOutgoingDraft(
  descriptor: NonNullable<ConnectorTool["outgoingDraft"]>,
  args: Record<string, unknown>,
  secrets: string[],
  extra?: { subjectFallback?: string },
) {
  const { kind, source, defaults = {} } = descriptor;
  const keys = draftKeys(descriptor, args);
  const editable = new Set(Object.values(keys));
  const preserved = new Set(descriptor.preservedKeys ?? []);
  // Attachments, HTML bodies and other options stay on the full approval card.
  if (
    Object.entries(args).some(([key, value]) => {
      if (editable.has(key)) return false;
      if (Object.hasOwn(defaults, key) && matchesDefault(defaults[key]!, value)) return false;
      if (preserved.has(key)) {
        if (typeof value === "boolean") return false;
        if (
          typeof value === "string" &&
          value.length > 0 &&
          value === redactSecrets(value, secrets)
        )
          return false;
      }
      return true;
    })
  )
    return undefined;
  let to: unknown;
  let cc: string | undefined;
  let bcc: string | undefined;
  if (kind === "email") {
    const parsedTo = keys.to ? formatEmailRecipientField(args[keys.to]) : { ok: false as const };
    if (!parsedTo.ok || parsedTo.value === undefined) return undefined;
    to = parsedTo.value;
    if (keys.cc) {
      const parsedCc = formatEmailRecipientField(args[keys.cc]);
      if (!parsedCc.ok) return undefined;
      if (parsedCc.value) cc = parsedCc.value;
    }
    if (keys.bcc) {
      const parsedBcc = formatEmailRecipientField(args[keys.bcc]);
      if (!parsedBcc.ok) return undefined;
      if (parsedBcc.value) bcc = parsedBcc.value;
    }
  } else {
    to = keys.to ? args[keys.to] : undefined;
  }
  const subject =
    kind === "email" && keys.subject
      ? Object.hasOwn(args, keys.subject)
        ? args[keys.subject]
        : (extra?.subjectFallback ?? "")
      : undefined;
  const values = {
    kind,
    ...(keys.to ? { to } : {}),
    ...(cc !== undefined ? { cc } : {}),
    ...(bcc !== undefined ? { bcc } : {}),
    body: kind === "email" && !Object.hasOwn(args, keys.body) ? "" : args[keys.body],
    ...(keys.subject ? { subject } : {}),
    ...(keys.replyTo ? { replyTo: args[keys.replyTo] } : {}),
  };
  // A redacted preview must never stand in for the exact message the person reviews.
  if (
    Object.values(values).some(
      (value) => typeof value === "string" && value !== redactSecrets(value, secrets),
    )
  )
    return undefined;
  const replyLink =
    descriptor.kind === "post" && descriptor.postLink && typeof values.replyTo === "string"
      ? `${descriptor.postLink}${encodeURIComponent(values.replyTo)}`
      : undefined;
  const singleRecipient =
    descriptor.kind === "email" && descriptor.singleRecipient ? (true as const) : undefined;
  const limits = descriptor.kind === "email" ? descriptor.limits : undefined;
  const parsed = OutgoingDraft.safeParse({
    source,
    keys,
    values,
    ...(singleRecipient ? { singleRecipient } : {}),
    ...(limits ? { limits } : {}),
    ...(replyLink ? { replyLink } : {}),
  }).data;
  return parsed && isValidOutgoingDraftValues(parsed, parsed.values) ? parsed : undefined;
}
