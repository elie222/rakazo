import * as z from "zod";
import { PAGE_TITLE_MAX_LENGTH } from "../artifacts/pages.js";
import { BotEmailRecipientSchema } from "../bots/bot-email.js";
import {
  botSecretDestinationSchema,
  LoginFieldLabels,
  OneTimeCodeTarget,
} from "../bots/bot-secrets.js";
import { FEEDBACK_KINDS } from "../bots/builtin-tools.js";
import { Id, ThinkingLevelSchema } from "../ids.js";
import { AgentImportSetupItemSchema } from "../integrations/agent-import-setup.js";
import { McpTransportSchema } from "../integrations/mcp.js";
import { McpAppCspSchema } from "../integrations/mcp-app.js";
import { OutgoingDraft } from "../integrations/outgoing-draft.js";
import { ToolQuestionSchema } from "../integrations/tool-question.js";
import { PhoneCallEndReason, PhoneCallStatus } from "../phone-calls/phone-calls.js";
import { MAX_CHART_DATA_ROWS } from "./chart-limits.js";
import { PointSourceBlock } from "./point-sources.js";

export const MessageRole = z.enum(["user", "bot", "system"]);
export const BotMessageIntent = z.enum(["request", "result", "question", "status", "fyi"]);
export type BotMessageIntent = z.infer<typeof BotMessageIntent>;

const ChartSpec = z.record(z.string(), z.any());

function embeddedChartRowCount(spec: Record<string, unknown>): number {
  const specData = Array.isArray(spec.data) ? spec.data.length : 0;
  const markData = Array.isArray(spec.marks)
    ? spec.marks.reduce((total, mark) => {
        if (!mark || typeof mark !== "object" || !Array.isArray(mark.data)) return total;
        return total + mark.data.length;
      }, 0)
    : 0;
  return specData + markData;
}

const ChartBlock = z
  .object({
    kind: z.literal("chart"),
    name: z.string(),
    /** Declarative Observable Plot spec, validated by render_plot before publish.
        z.any keeps the inferred type JSON-assignable for persistence. */
    spec: ChartSpec,
    data: z.array(z.any()).max(MAX_CHART_DATA_ROWS),
  })
  .superRefine((block, ctx) => {
    if (block.data.length + embeddedChartRowCount(block.spec) <= MAX_CHART_DATA_ROWS) return;
    ctx.addIssue({
      code: "custom",
      message: `Chart data exceeds the ${MAX_CHART_DATA_ROWS.toLocaleString("en-US")}-row limit`,
    });
  });

export const ProductItemSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  href: z.string().max(2_048).optional(),
  /** The store's page for the order this item is in, once it is bought. */
  orderHref: z.string().max(2_048).optional(),
  images: z.array(z.string().max(2_048)).max(5),
  isHotel: z.boolean().optional(),
  price: z.string().max(80).optional(),
  badge: z.string().max(80).optional(),
  store: z.string().max(120).optional(),
  rating: z.number().min(0).max(5).optional(),
  reviews: z.number().int().nonnegative().optional(),
  /** False for a sold-out item, which can offer to watch for its restock. */
  inStock: z.boolean().optional(),
  /** The option shown, such as a size or color. */
  variant: z.string().trim().min(1).max(120).optional(),
});

const MAX_PRODUCTS = 10;
export const ProductsInputSchema = z.strictObject({
  items: z.array(ProductItemSchema).min(1).max(MAX_PRODUCTS),
});
export const ProductsBlock = ProductsInputSchema.extend({ kind: z.literal("products") });
export type ProductItem = z.infer<typeof ProductItemSchema>;

/** What a routine row in the chat says happened. */
export const RoutineEventChange = z.enum([
  "created",
  "updated",
  "enabled",
  "disabled",
  "deleted",
  "ended",
]);
export type RoutineEventChange = z.infer<typeof RoutineEventChange>;

/**
 * An option added to a new user's first bot's opening question: clients open the agent import
 * instead of answering with it, and hide it where there is no importer.
 */
export const AGENT_IMPORT_ASK_ACTION_ID = "agent-import";

export const SecretAskPurpose = z.enum(["otp", "password", "api_key"]);
export type SecretAskPurpose = z.infer<typeof SecretAskPurpose>;

/** The settings a bot can change on itself from chat. */
export const BotSettingsValuesSchema = z.object({
  modelProvider: z.string().trim().min(1).max(80).nullable().optional(),
  modelId: z.string().trim().min(1).max(200).nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
  autoSpeak: z.boolean().optional(),
  voiceId: z.string().max(120).nullable().optional(),
});
export type BotSettingsValues = z.infer<typeof BotSettingsValuesSchema>;

/** A payment's order as read from the page: every value is page text, none of it checked. */
export const AskReceipt = z.object({
  /** The pay button's label. */
  button: z.string().max(200).optional(),
  items: z.array(z.object({ name: z.string().max(200), amount: z.string().max(100) })).max(30),
  /** Order lines the card leaves out; `atLeast` when the page may list even more. */
  more: z.object({ count: z.number().int().positive(), atLeast: z.boolean() }).optional(),
  /** What is paid: the amount the button names, or else the page's total. */
  amount: z.string().max(100).optional(),
  amountSource: z.enum(["button", "page"]),
  /** The page's total beside a button that names its own amount. */
  total: z.string().max(100).optional(),
});
export type AskReceipt = z.infer<typeof AskReceipt>;

// In display order, with the potentially long instructions last.
export const RoutineApprovalField = z.enum([
  "active",
  "name",
  "schedule",
  "timezone",
  "nextRun",
  "sendToMessagingApp",
  "inChat",
  "prompt",
]);
export type RoutineApprovalField = z.infer<typeof RoutineApprovalField>;

const RoutineApprovalValue = z.union([z.string(), z.boolean(), z.null()]);
const RoutineApprovalChange = z.object({
  field: RoutineApprovalField,
  before: RoutineApprovalValue,
  after: RoutineApprovalValue,
});
export type RoutineApprovalChange = z.infer<typeof RoutineApprovalChange>;

const RoutineUpdateApproval = z.object({
  changes: z.array(RoutineApprovalChange).min(1).max(RoutineApprovalField.options.length),
  reason: z.string().optional(),
});
export type RoutineUpdateApproval = z.infer<typeof RoutineUpdateApproval>;

const AskOption = z.object({ id: Id, label: z.string() });
/** One question of a card that asks several; option ids are unique across the card. */
export const AskQuestion = z.object({
  text: z.string(),
  multiple: z.literal(true).optional(),
  options: z.array(AskOption),
});
export type AskQuestion = z.infer<typeof AskQuestion>;

/** The options picked for one question and the person's own text. Neither means it was skipped. */
export const AskQuestionAnswer = z.object({
  selectedIds: z.array(Id).max(4),
  otherAnswer: z.string().trim().min(1).optional(),
});
export type AskQuestionAnswer = z.infer<typeof AskQuestionAnswer>;

export const MessageBlock = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("text"),
    text: z.string(),
    /** A peer turn's reply the person needs to see in their own chat. */
    peerInline: z.literal(true).optional(),
  }),
  z.object({
    kind: z.literal("card"),
    lines: z.array(z.object({ k: z.string(), v: z.string() })),
  }),
  z.object({
    kind: z.literal("ask"),
    text: z.string(),
    approvalEffectId: Id.optional(),
    outgoingDraft: OutgoingDraft.optional(),
    instructionUpdate: z
      .object({
        botId: Id,
        before: z.string(),
        after: z.string(),
        reason: z.string(),
        undoVersionId: Id.optional(),
      })
      .optional(),
    /** A settings change made from chat; undo writes `before` back while `after` still holds. */
    settingsUpdate: z
      .object({ botId: Id, before: BotSettingsValuesSchema, after: BotSettingsValuesSchema })
      .optional(),
    detail: z.string().optional(),
    detailFormat: z.enum(["text", "code"]).optional(),
    /** Older clients keep showing the text literally. */
    detailMarkdown: z.literal(true).optional(),
    multiple: z.literal(true).optional(),
    selectedIds: z.array(Id).optional(),
    otherAnswer: z.string().optional(),
    /**
     * Several questions on one card, answered together. `text` then holds them all, numbered, and
     * `actions` stays empty, so older clients show a question that is answered by typing.
     */
    questions: z.array(AskQuestion).optional(),
    /** One per question, in order; absent when typed text answered the whole card. */
    answers: z.array(AskQuestionAnswer).optional(),
    /** A proposed routine edit. The detail remains readable by clients using the plain card. */
    routineUpdate: RoutineUpdateApproval.optional(),
    /** On a payment card, the order as the page shows it, drawn as a receipt in place of `detail`. */
    receipt: AskReceipt.optional(),
    input: z.enum(["text", "secret"]).optional(),
    /** Why the secret is needed; drives field label on the masked card. */
    purpose: SecretAskPurpose.optional(),
    // Records what the runtime could produce under either deployment mode, so
    // an ask persisted before an owner toggles the private-HTTP flag still
    // validates on replay.
    credential: botSecretDestinationSchema({ allowPrivateHttpOrigin: true }).optional(),
    /** A texted or emailed code for this site's page; answered once, never saved. */
    oneTimeCode: OneTimeCodeTarget.optional(),
    /** On a login card, the saved login this card replaces and the site it is saved for. */
    replaces: z.object({ id: z.string().max(64), origin: z.string().max(2048) }).optional(),
    /** The fields a login card asks for, by label; absent means DEFAULT_LOGIN_FIELD_LABELS. */
    loginFields: LoginFieldLabels.optional(),
    /** On a login card in a shared Space: the site stays signed in for everyone in it. */
    sharedBrowser: z.literal(true).optional(),
    /** On a fetch approval, the site an "always" answer allows. */
    site: z.string().optional(),
    /** On a fetch approval, the card may also be answered to allow every site. */
    emailEnvelope: z
      .object({ to: z.array(BotEmailRecipientSchema), cc: z.array(BotEmailRecipientSchema) })
      .optional(),
    emailRecipients: z.array(BotEmailRecipientSchema).min(1).max(10).optional(),
    anySite: z.literal(true).optional(),
    status: z.enum(["pending", "answered"]).optional(),
    answer: z.string().optional(),
    /** Composer message that durably records this answer; absent on older or card-only replies. */
    answerMessageId: z.string().optional(),
    /** A secret request the user dismissed instead of answering. */
    dismissed: z.literal(true).optional(),
    /** An approval nobody answered before an unattended run's card expired; it was not done. */
    expired: z.literal(true).optional(),
    /** A login the user used for this run only instead of saving it. */
    remembered: z.literal(false).optional(),
    actions: z
      .array(
        z.object({
          id: z.string(),
          label: z.string(),
          outcome: z.enum(["created", "cancelled"]).optional(),
        }),
      )
      .optional(),
  }),
  z.object({
    kind: z.literal("choice"),
    question: z.string(),
    subtitle: z.string().optional(),
    options: z.array(z.object({ id: z.string(), letter: z.string(), label: z.string() })),
    /** Set once the user picks an option; renders the picker as answered. */
    answerId: z.string().optional(),
  }),
  z.object({
    /** Inline app authorization card: logo, name, one-line
        description, and an Authorize button that flips to connected. */
    kind: z.literal("app_connect"),
    organizationConnectionId: z.string().optional(),
    requestedByUserId: z.string().optional(),
    accountParentId: z.string().optional(),
    accountServerId: z.string().optional(),
    /** Absent on cards stored before connector ids; the server reads those as its default. */
    connectorId: z.string().optional(),
    provider: z.string(),
    name: z.string(),
    description: z.string(),
    logo: z.string().nullable(),
    status: z.enum(["pending", "connected", "dismissed"]),
  }),
  z.object({
    kind: z.literal("connect"),
    name: z.string(),
    initial: z.string(),
    color: z.string(),
    status: z.enum(["pending", "connected"]),
  }),
  z.object({
    kind: z.literal("computer"),
    state: z.string(),
    text: z.string(),
  }),
  z.object({
    /** Transcript card left in the thread when the bot hangs up a voice call. */
    kind: z.literal("voice_call"),
    /** Absent when the call had no client nonce to derive an id from. */
    callId: z.string().optional(),
    title: z.string(),
    farewell: z.string(),
    /** Connected time the caller's client measured; absent when the bot hung up. */
    durationSeconds: z.number().int().nonnegative().optional(),
  }),
  z.object({
    /** The bot is calling the user; the card tracks the call from ringing to its outcome. */
    kind: z.literal("call_request"),
    callId: z.string(),
    /** Why the bot is calling, shown on the incoming call. */
    reason: z.string(),
    /** The bot's first spoken sentence once the user answers. */
    opening: z.string(),
    status: z.enum(["ringing", "answered", "declined", "missed"]),
    expiresAt: z.string(),
    /** Lets the answering client recover if the acceptance response is lost. */
    answerKey: z.uuid().optional(),
    answerConfirmed: z.literal(true).optional(),
    /** Connected time the user's client measured after answering. */
    durationSeconds: z.number().int().nonnegative().optional(),
  }),
  z.object({
    /**
     * A phone call the bot placed to a business for the user, tracked from dialing to its
     * outcome. The transcript lives on the call; `lines` counts it so a client re-reads it when
     * the count changes.
     */
    kind: z.literal("phone_call"),
    callId: z.uuid(),
    /** E.164 number the call went to. */
    to: z.string(),
    /** Who the bot said the number belongs to. */
    toLabel: z.string(),
    goal: z.string(),
    status: PhoneCallStatus,
    endReason: PhoneCallEndReason.optional(),
    /** The call agent's summary once it ends: what was agreed, reference numbers, next steps. */
    outcome: z.string().optional(),
    /** What the call agent is waiting on the user for; their next message on the card answers it. */
    question: z.string().optional(),
    lines: z.number().int().nonnegative(),
    durationSeconds: z.number().int().nonnegative().optional(),
    /** How long the credits allow when placed; only when that is less than the call's own limit. */
    availableSeconds: z.number().int().nonnegative().optional(),
    /** Where a credit-charged call stops unless more credit is held; it moves as holds renew. */
    endsAt: z.string().optional(),
  }),
  z.object({ kind: z.literal("meta"), text: z.string() }),
  z.object({
    kind: z.literal("feedback_receipt"),
    reportId: Id,
    reportKind: z.enum(FEEDBACK_KINDS),
    description: z.string(),
  }),
  /**
   * A routine was created, changed, switched on or off, or deleted. The name only, never the
   * prompt, and no `text` field on purpose: clients word the row, and the model never sees it.
   */
  z.object({
    kind: z.literal("routine_event"),
    change: RoutineEventChange,
    name: z.string().max(200),
    /** A webhook starts the routine: the creator's client can show its URL and the bot's key. */
    webhook: z.literal(true).optional(),
    /** A Git webhook starts the routine: the creator's client can show its Git URL and secret. */
    github: z.literal(true).optional(),
  }),
  /**
   * Marks a user message as what woke the bot (a webhook, an email, a chat message). Its text
   * block is the bot's full prompt, so chats, previews and search leave the message out.
   */
  z.object({ kind: z.literal("delivery"), hop: z.number().int().min(1).optional() }),
  z.object({
    kind: z.literal("progress"),
    text: z.string(),
    /** Provider-generated tool status rather than assistant-authored narration. */
    activity: z.literal(true).optional(),
    modelRetry: z.literal(true).optional(),
    /** Scheduled resumption after a provider usage limit. Epoch milliseconds. */
    quotaRetryAt: z.number().int().positive().optional(),
    /** The person sees this text as the reply while it is written, so a call can say it then. */
    shown: z.literal(true).optional(),
    pendingToolNames: z.array(z.string()).optional(),
  }),
  z.object({
    /** Transient live reasoning text shown when tool activity is on; never persisted. */
    kind: z.literal("thinking"),
    text: z.string(),
  }),
  z.object({
    kind: z.literal("steps"),
    steps: z.array(
      z.object({
        label: z.string(),
        count: z.number().int().positive(),
        viaCodeMode: z.literal(true).optional(),
        /** What the bot wrote just before this step, kept out of its reply. */
        note: z.string().optional(),
        /** How many of this step's calls succeeded, failed, or were stopped before finishing. */
        outcomes: z
          .object({
            succeeded: z.number().int().positive().optional(),
            failed: z.number().int().positive().optional(),
            stopped: z.number().int().positive().optional(),
          })
          .optional(),
      }),
    ),
    durationMs: z.number().int().nonnegative().optional(),
    /** A quiet peer turn's collapsed work, kept in the transcript. */
    peerInline: z.literal(true).optional(),
    /** The final peer reply for conversation retention, separate from working notes. */
    peerReply: z.string().optional(),
  }),
  z.object({
    kind: z.literal("subagent"),
    agentId: z.string(),
    name: z.string(),
    task: z.string(),
    activity: z
      .array(z.object({ label: z.string(), count: z.number().int().positive() }))
      .optional(),
    filesMessageId: Id.optional(),
    status: z.enum(["running", "completed", "failed"]),
    progress: z.string().optional(),
    result: z.string().optional(),
  }),
  z.object({
    kind: z.literal("child_bot"),
    botId: z.string(),
    name: z.string(),
    status: z.enum(["created", "archived", "deleted"]),
  }),
  z.object({
    /** Compact card for a remote cloud coding agent (not the bot computer). */
    kind: z.literal("cloud_agent"),
    agentId: z.string(),
    title: z.string(),
    status: z.enum(["running", "finished", "failed", "cancelled", "expired"]),
    url: z.string(),
    branch: z.string().optional(),
    prUrl: z.string().optional(),
    latestRunId: z.string().optional(),
  }),
  z.object({
    kind: z.literal("skill_draft"),
    skillId: Id,
    name: z.string(),
    goal: z.string(),
    playbook: z.object({
      whenToUse: z.string(),
      inputs: z.array(z.string()),
      steps: z.array(z.string()),
      howToCheck: z.string(),
      whatToReturn: z.string(),
      approvalBoundaries: z.string(),
      failureHandling: z.string(),
    }),
    status: z.enum(["draft", "saved"]),
  }),
  ChartBlock,
  ProductsBlock,
  PointSourceBlock,
  z.object({
    /** Approval card for an agent-created MCP server. The user completes the
        OAuth popup (or confirms no authorization is needed) in the UI. The
        status persists so the card renders its decision after a remount. */
    kind: z.literal("mcp_approval"),
    name: z.string(),
    serverId: Id,
    transport: McpTransportSchema,
    endpoint: z.string().nullable(),
    needsOAuth: z.boolean(),
    status: z.enum(["pending", "connected", "dismissed"]).default("pending"),
  }),
  z.object({
    /** Inline prompt to end a free trial early when a trial-restricted feature is blocked. */
    kind: z.literal("trial_upgrade"),
    feature: z.enum(["media"]),
  }),
  z.object({
    kind: z.literal("import_setup"),
    items: z.array(AgentImportSetupItemSchema),
    /** Set on checklists an earlier Undo retired, with `items` emptied; it is then hidden. */
    undone: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("image"),
    /** Explicit visual input requested by a confirmation-aware client. */
    imageHandling: z.literal("confirm").optional(),
    /** The sender kept the image in chat and excluded it from model turns. */
    skipModel: z.literal(true).optional(),
    artifactId: Id,
    mimeType: z.string(),
    name: z.string(),
  }),
  z.object({
    kind: z.literal("file"),
    artifactId: Id,
    mimeType: z.string(),
    name: z.string(),
    size: z.number().int().nonnegative(),
  }),
  z.object({
    /**
     * An MCP server's app showing one tool call. The app's HTML is a hidden artifact; the
     * arguments and result are what its view receives, the result as the bot got it (credentials
     * redacted).
     */
    kind: z.literal("app"),
    artifactId: Id,
    server: z.string().max(200),
    tool: z.string().max(200),
    toolArguments: z.record(z.string(), z.any()),
    toolResult: z.record(z.string(), z.any()),
    csp: McpAppCspSchema.optional(),
    prefersBorder: z.boolean().optional(),
  }),
  z.object({
    /**
     * A tool's server asking the person something while its call waits (MCP elicitation). Only
     * the run's own user answers it, and only while the call is open; the call ends it as
     * expired otherwise.
     */
    kind: z.literal("tool_question"),
    question: ToolQuestionSchema,
    status: z.enum(["pending", "accepted", "declined", "expired"]),
    expiresAt: z.string(),
    /** The waiting call's one-time key: an answer is sealed to it, so only that call reads it. */
    publicKey: z.string().max(64),
    /** The person's values sealed to `publicKey`, held only until the waiting call takes them. */
    sealedValues: z.string().max(100_000).optional(),
  }),
  z.object({
    /** A page the bot saved. Title and version are as sent; read the page for its latest. */
    kind: z.literal("page"),
    pageId: Id,
    version: z.number().int().positive(),
    title: z.string().max(PAGE_TITLE_MAX_LENGTH),
  }),
  z.object({
    kind: z.literal("handoff"),
    fromBotId: Id,
    toBotId: Id,
    text: z.string(),
    /** Links ownership transfers in one user-started group turn. */
    hop: z.number().int().positive().optional(),
  }),
  z.object({
    /** A group-chat message delivered into a member bot's own thread. */
    kind: z.literal("channel_message"),
    provider: z.string(),
    /** Per-message network when a provider spans multiple transports. */
    transport: z.string().optional(),
    channelId: Id,
    fromAddress: z.string(),
    fromLabel: z.string(),
    text: z.string(),
    hop: z.number().int().nonnegative().optional(),
  }),
  z.object({
    /** Shown in the sending bot's own chat, so the user can see what it sent. */
    kind: z.literal("bot_message_sent"),
    toBotId: Id,
    toBotName: z.string(),
    text: z.string(),
    intent: BotMessageIntent.optional(),
    /** True when delivery explicitly left the sender's chat unread. */
    markUnread: z.literal(true).optional(),
  }),
  z.object({
    /** Delivered into the receiving bot's own chat as the prompt that woke it. */
    kind: z.literal("bot_message_received"),
    fromBotId: Id,
    fromBotName: z.string(),
    text: z.string(),
    intent: BotMessageIntent.optional(),
    /** Sender-thread echo this delivery answers, when applicable. */
    returnToMessageId: Id.optional(),
    /** Links in a bot-started chain; absent when a person started it. */
    hop: z.number().int().nonnegative().optional(),
    /** The update includes files on a shared computer instead of attachment blocks. */
    hasSharedFiles: z.literal(true).optional(),
    /** True when delivery explicitly left the recipient's chat unread. */
    markUnread: z.literal(true).optional(),
    /** True when the sender already posted a user-visible message in its own chat during this run. */
    senderMessagedUser: z.literal(true).optional(),
  }),
]);
export type MessageBlock = z.infer<typeof MessageBlock>;

export function peerReceiptMarksUnread(blocks: unknown): boolean {
  return (
    Array.isArray(blocks) &&
    blocks.some(
      (block) =>
        (block?.kind === "bot_message_received" || block?.kind === "bot_message_sent") &&
        block.markUnread === true,
    )
  );
}

/** One call a reply kept for the bot's later turns: what it was sent and what came back. */
export const ToolStepCallSchema = z.object({
  viaCodeMode: z.literal(true).optional(),
  /** The call's arguments as JSON. */
  arguments: z.string().optional(),
  result: z.string().optional(),
  /** The screenshot the call returned, kept as a hidden artifact runs read. */
  image: z.object({ artifactId: z.string() }).optional(),
  /** The call ended in an error; its result is that error. */
  failed: z.literal(true).optional(),
});
export type ToolStepCall = z.infer<typeof ToolStepCallSchema>;

/**
 * What a bot reply's tool calls were sent and returned, for its later runs to replay. Stored
 * encrypted beside the message, never in its blocks, so clients never receive it. One entry per
 * step of the message's steps blocks, in order; null for a step whose calls were not all kept.
 */
export const ToolHistorySchema = z.object({
  steps: z.array(z.object({ tool: z.string(), calls: z.array(ToolStepCallSchema) }).nullable()),
  /**
   * The turn this reply ended, exactly as the model was sent it and answered (opaque, written by
   * the runtime), so the bot's next turn can send it unchanged and the provider can reuse it
   * from its prompt cache.
   */
  transcript: z.string().optional(),
});
export type ToolHistory = z.infer<typeof ToolHistorySchema>;
/** A step as a run replays it: what the UI shows, with its tool and kept calls when it has them. */
export type HistoryToolStep = Extract<MessageBlock, { kind: "steps" }>["steps"][number] & {
  tool?: string;
  calls?: ToolStepCall[];
};

export function isModelImageBlock(
  block: MessageBlock,
): block is Extract<MessageBlock, { kind: "image" }> & { skipModel?: never } {
  return block.kind === "image" && block.skipModel !== true;
}

/**
 * The run of consecutive pictures that starts at `index`, or null when `index` is not a picture or
 * not the first of its run. A lone picture is a run of one. Web and mobile both group a message's
 * pictures by it; `isPicture` narrows which image blocks a client draws as pictures.
 */
export function consecutiveImageRun<T extends { kind: string }>(
  items: readonly T[],
  index: number,
  isPicture: (item: T) => boolean = () => true,
): (T & { kind: "image" })[] | null {
  const matches = (item: T | undefined): item is T & { kind: "image" } =>
    item?.kind === "image" && isPicture(item);
  const first = items[index];
  if (!matches(first) || matches(items[index - 1])) return null;
  const pictures = [first];
  for (let at = index + 1; at < items.length; at += 1) {
    const item = items[at];
    if (!matches(item)) break;
    pictures.push(item);
  }
  return pictures;
}
