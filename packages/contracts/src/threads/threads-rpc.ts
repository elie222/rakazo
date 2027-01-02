import { eventIterator, oc } from "@orpc/contract";
import * as z from "zod";
import { IncomingBotCallSchema } from "../bots/bot.js";
import { LOGIN_FIELD_LIMIT, LoginFieldInput } from "../bots/bot-secrets.js";
import { Id } from "../ids.js";
import {
  TOOL_QUESTION_FIELDS_MAX,
  ToolQuestionValueSchema,
} from "../integrations/tool-question.js";
import { NativeCalendarDeviceKey } from "../native-device/device-key.js";
import { NativeCalendarRequest } from "../native-device/native-device.js";
import { CalendarResponse } from "../personal-calendar/personal-calendar.js";
import { botId } from "../rpc/inputs.js";
import { SpaceChangeKind } from "../spaces/space.js";
import { CodeModeActivity } from "./code-mode.js";
import {
  DashboardDismissInputSchema,
  DashboardDismissOutputSchema,
  DashboardListInputSchema,
  DashboardListOutputSchema,
} from "./dashboard.js";
import { ProductEventSchema } from "./events.js";
import {
  ExternalConversationAsksSchema,
  ExternalConversationPolicySchema,
  UpdateExternalConversationPolicyInput,
} from "./external-conversations.js";
import { MessageReactionSchema } from "./reactions.js";
import { SEARCH_QUERY_MAX_LENGTH, SearchHitKindSchema, SearchQueryOutputSchema } from "./search.js";
import { ChatAlertSchema, ThreadMessagePageSchema, ThreadSnapshotSchema } from "./thread.js";
import { CartItemSchema, PinnedMessageSchema, ThreadMessageSchema } from "./thread-message.js";
import {
  chatTarget,
  threadSendInput,
  threadSendOutput,
  threadSendWithRoutinesInput,
  threadTarget,
} from "./thread-send.js";

/** An answer to a run's waiting card, in whichever conversation the input names. */
const answerFields = {
  /** A tap applies only to the approval the caller saw. */
  approvalEffectId: Id.optional(),
  runId: Id,
  messageId: Id,
  answer: z.union([
    z.string(),
    z.object({ selectedIds: z.array(Id).max(4), otherAnswer: z.string().trim().min(1).optional() }),
  ]),
  /** Carries the call id for an answer spoken during a call. */
  clientNonce: z.string().min(1).max(200).optional(),
  /** A login card's answer, one per requested field; `answer` is then empty. */
  fields: z.array(LoginFieldInput).min(1).max(LOGIN_FIELD_LIMIT).optional(),
  /** A login card's answer from apps that predate `fields`; `answer` carries its password. */
  username: z.string().min(1).max(512).optional(),
  /** Only for a login card: use the login for this run only instead of saving it. */
  remember: z.literal(false).optional(),
  /** Turns down a pending secret request; `answer` is then empty. */
  dismiss: z.literal(true).optional(),
};
/** What every waiting-card answer carries, whichever conversation it is in. */
export type CardAnswer = z.infer<z.ZodObject<typeof answerFields>>;

const savesLogin = (input: CardAnswer) =>
  input.remember === undefined || Boolean(input.fields ?? input.username);
const SAVES_LOGIN = {
  message: "Only a website login can be used without saving it",
  path: ["remember"],
};
const answersOrDismisses = (input: CardAnswer) =>
  input.dismiss
    ? input.answer === "" && !input.username && !input.fields && !input.clientNonce
    : input.fields
      ? input.answer === "" && !input.username
      : typeof input.answer === "string"
        ? input.answer.length > 0
        : input.answer.selectedIds.length > 0 || Boolean(input.answer.otherAnswer);
const ANSWERS_OR_DISMISSES = "Send either an answer or a dismissal";

const externalConversationTarget = z.object({ externalConversationId: Id });
const cartTarget = chatTarget.safeExtend({ expectedThreadId: Id });

export const NotificationResumeReason = z.enum([
  "initial",
  "no_checkpoint",
  "query_error",
  "query_fetching",
  "query_error_and_fetching",
]);
export type NotificationResumeReason = z.infer<typeof NotificationResumeReason>;

export const threadsRpc = {
  threads: {
    sideChats: oc
      .input(botId)
      .output(z.array(z.object({ id: Id, messageId: Id, question: z.string() }))),
    startSideChat: oc
      .input(botId.extend({ messageId: Id, clientNonce: Id.max(200).optional() }))
      .output(z.object({ id: Id })),
    head: oc.input(chatTarget).output(
      z.object({
        threadId: Id,
        cursor: z.number().int().min(-1),
      }),
    ),
    get: oc.input(chatTarget).output(ThreadSnapshotSchema),
    messages: oc
      .input(
        chatTarget.safeExtend({
          before: z.number().int().nonnegative().optional(),
          includePeerRuns: z.boolean().optional(),
          includePeerReceipts: z.boolean().optional(),
          around: z
            .object({
              messageId: Id.optional(),
              seq: z.number().int().nonnegative().optional(),
            })
            .optional(),
        }),
      )
      .output(ThreadMessagePageSchema),
    codeModeActivity: oc
      .input(z.object({ threadId: Id, messageId: Id }))
      .output(z.array(CodeModeActivity)),
    /** The whole chat as a Markdown file, for anyone who can read it. */
    exportMarkdown: oc
      .input(threadTarget)
      .output(z.object({ fileName: z.string(), markdown: z.string() })),
    subscribe: oc
      .input(chatTarget.safeExtend({ cursor: z.number().int().min(-1) }))
      .output(eventIterator(ProductEventSchema)),
    send: oc.input(threadSendInput).output(threadSendOutput),
    /**
     * A send that also test-runs the mentioned routines: the message and every run commit
     * together, keyed by the nonce. A separate procedure, because an API without it must
     * reject the call rather than strip the routines and send only the text.
     */
    sendWithRoutines: oc
      .input(threadSendWithRoutinesInput)
      .output(z.object({ routineRunIds: z.array(Id), send: threadSendOutput.optional() })),
    nativeCalendarPending: oc
      .input(botId.extend({ deviceKey: NativeCalendarDeviceKey }))
      .output(z.array(NativeCalendarRequest)),
    nativeCalendarClaim: oc
      .input(
        NativeCalendarRequest.pick({ id: true, runId: true, threadId: true }).extend({
          deviceKey: NativeCalendarDeviceKey,
          attemptId: z.uuidv4().optional(),
        }),
      )
      .output(NativeCalendarRequest.nullable()),
    nativeCalendarResult: oc
      .input(
        NativeCalendarRequest.pick({ id: true, runId: true, threadId: true }).extend({
          deviceKey: NativeCalendarDeviceKey,
          attemptId: z.uuidv4().optional(),
          response: CalendarResponse,
        }),
      )
      .output(z.object({ accepted: z.boolean() })),
    diagnose: oc
      .input(chatTarget.safeExtend({ messageId: Id.optional(), expectedThreadId: Id.optional() }))
      .output(z.string().nullable()),
    replies: oc
      .input(
        chatTarget.safeExtend({ messageId: Id, before: z.number().int().nonnegative().optional() }),
      )
      .output(
        z.object({
          messages: z.array(ThreadMessageSchema),
          runIds: z.array(Id),
          nextCursor: z.number().nullable(),
        }),
      ),
    pins: oc.input(chatTarget).output(z.array(PinnedMessageSchema)),
    createReplyPage: oc
      .input(chatTarget.safeExtend({ messageId: Id }))
      .output(z.object({ pageId: Id })),
    setPin: oc
      .input(chatTarget.safeExtend({ messageId: Id, pinned: z.boolean() }))
      .output(z.object({ ok: z.literal(true) })),
    cart: oc
      .input(cartTarget.safeExtend({ checkout: z.object({ botId: Id.optional() }).optional() }))
      .output(z.array(CartItemSchema)),
    addCartItem: oc
      .input(
        cartTarget.safeExtend({
          messageId: Id,
          index: z.number().int().nonnegative(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    clearCart: oc
      .input(
        cartTarget.safeExtend({
          only: z.array(Id).min(1).max(50),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    react: oc
      .input(
        chatTarget.safeExtend({
          messageId: Id,
          reaction: MessageReactionSchema,
          clientNonce: z.string().min(1).max(200),
        }),
      )
      .output(z.object({ ok: z.literal(true), runIds: z.array(Id).optional() })),
    skipImage: oc
      .input(chatTarget.safeExtend({ messageId: Id, artifactId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    stop: oc.input(chatTarget).output(z.object({ ok: z.literal(true) })),
    /** Runs a failed reply again from the message that started it. */
    retry: oc.input(chatTarget.safeExtend({ runId: Id })).output(z.object({ runId: Id })),
    // Its own route, so a server without it refuses rather than stopping the whole chat.
    stopHelper: oc
      .input(chatTarget.safeExtend({ messageId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    followUp: oc
      .input(
        threadTarget.safeExtend({
          text: z.string().min(1),
          /** Carries the call id, so a turn taken mid-run stays in the call's card. */
          clientNonce: z.string().min(1).max(200).optional(),
          /** The chat the call is in; refused when the bot's chat for this person moved. */
          expectedThreadId: Id.optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    /** The client hung up: close the call card and let the bot finish what was asked on it. */
    endCall: oc
      // ":" separates the call id from the nonce suffix, so it can never appear inside one.
      .input(
        botId.safeExtend({
          callId: z
            .string()
            .min(1)
            .max(200)
            .regex(/^[^:]+$/),
          /** How long the call was connected, measured from pickup on the caller's client. */
          durationSeconds: z
            .number()
            .int()
            .nonnegative()
            .max(7 * 24 * 60 * 60)
            .optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    /** The user picked up the bot's call: returns what the bot opens with. */
    answerCall: oc
      .input(
        botId.safeExtend({
          callId: z
            .string()
            .min(1)
            .max(200)
            .regex(/^[^:]+$/),
          answerKey: z.uuid().optional(),
        }),
      )
      .output(
        z.object({ opening: z.string(), reason: z.string(), answerKey: z.uuid().optional() }),
      ),
    /** Acknowledge that the answering client received and saved its pickup. */
    confirmCallAnswer: oc
      .input(botId.safeExtend({ callId: z.uuid(), answerKey: z.uuid() }))
      .output(z.object({ ok: z.literal(true) })),
    /** Release an unanswered pickup whose response could not reach its client. */
    releaseCallAnswer: oc
      .input(botId.safeExtend({ callId: z.uuid(), answerKey: z.uuid() }))
      .output(z.object({ ok: z.literal(true) })),
    /** The user turned the bot's call down, asked for it later, or it rang out. */
    declineCall: oc
      .input(
        botId.safeExtend({
          callId: z
            .string()
            .min(1)
            .max(200)
            .regex(/^[^:]+$/),
          outcome: z.enum(["declined", "missed"]),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    clear: oc.input(threadTarget).output(z.object({ ok: z.literal(true) })),
    answer: oc
      .input(
        chatTarget
          .safeExtend({
            ...answerFields,
            /** The chat a call is in; refused when the bot's chat for this person moved. */
            expectedThreadId: Id.optional(),
          })
          .refine(savesLogin, SAVES_LOGIN)
          .refine(answersOrDismisses, ANSWERS_OR_DISMISSES),
      )
      .output(z.object({ ok: z.literal(true) })),
    /** Answers a tool's question card while its call waits; only the run's own user may. */
    answerToolQuestion: oc
      .input(
        chatTarget.safeExtend({
          messageId: Id,
          action: z.enum(["accept", "decline"]),
          values: z
            .record(z.string().max(64), ToolQuestionValueSchema)
            .refine((values) => Object.keys(values).length <= TOOL_QUESTION_FIELDS_MAX)
            .optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    /** `unreadAfterSeq`: the seq read up to before this call, null when nothing was unread. */
    markRead: oc
      .input(
        chatTarget.safeExtend({
          expectedThreadId: Id.optional(),
          // Highest sequence the client has actually rendered. Caps the advance so a cached
          // transcript cannot acknowledge unseen messages (rakazo#8449); omitted reads to latest.
          displayedSeq: z.number().int().nonnegative().optional(),
        }),
      )
      .output(
        z.object({
          ok: z.literal(true),
          unreadAfterSeq: z.number().int().nullable(),
          unread: z.boolean().optional(),
        }),
      ),
    /** With `messageId`, the chat reads as unread from that message: the next open puts New above it. */
    markUnread: oc
      .input(chatTarget.and(z.object({ messageId: Id.optional() })))
      .output(z.object({ ok: z.literal(true) })),
    /** Hides the chat from the caller's list until `until`; null wakes it now. */
    snooze: oc
      .input(threadTarget.and(z.object({ until: z.iso.datetime({ offset: true }).nullable() })))
      .output(z.object({ ok: z.literal(true) })),
    /** Mutes the chat for the caller: no pushes or alerts for its news. */
    mute: oc
      .input(threadTarget.and(z.object({ muted: z.boolean() })))
      .output(z.object({ ok: z.literal(true) })),
  },
  notifications: {
    /**
     * Run alerts for the signed-in user's chats in this space, live while connected. `roster`
     * says `spaces.list` may have changed, `computerUpdates` that `computer.updates` may have,
     * `runs` that `runs.list` and `routines.history` may have, `routines` that `routines.list`
     * may have, and `organizations` that `organizations.list` and `organizations.members.list`
     * may have; each is sent on open unless a cursor covers it.
     */
    subscribe: oc
      .input(
        z
          .object({
            desktopAlerts: z.literal(true).optional(),
            cursor: z.string().max(128).optional(),
            resume: z
              .object({
                attempt: z.number().int().min(0).max(1_000_000).optional(),
                reason: NotificationResumeReason.optional(),
              })
              .optional(),
          })
          .optional(),
      )
      .output(
        eventIterator(
          z.object({
            type: z.enum([
              "alert",
              "roster",
              ...SpaceChangeKind.options,
              "organizations",
              "heartbeat",
            ]),
            cursor: z.string().optional(),
            /** On a roster signal: the member's own state may have changed, not just shared data. */
            own: z.boolean().optional(),
            alert: ChatAlertSchema.optional(),
            /** Only chat events contributed to this roster signal. */
            chatOnly: z.literal(true).optional(),
          }),
        ),
      ),
    subscribeCalls: oc.output(
      eventIterator(
        z.object({
          type: z.enum(["incoming.calls", "heartbeat"]),
          payload: z.object({ calls: z.array(IncomingBotCallSchema) }).optional(),
        }),
      ),
    ),
    declineIncomingCall: oc
      .input(z.object({ callId: z.string().uuid() }))
      .output(z.object({ ok: z.literal(true) })),
    registerCallPush: oc
      .input(
        z
          .object({
            deviceId: z.string().uuid(),
            platform: z.enum(["ios", "android"]),
            expoToken: z.string().min(8).max(512).regex(/^\S+$/).optional(),
            voipToken: z
              .string()
              .regex(/^[a-fA-F0-9]{64,200}$/)
              .optional(),
            voipAppId: z
              .string()
              .max(255)
              .regex(/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/)
              .optional(),
          })
          .refine((value) =>
            Boolean(value.expoToken || (value.platform === "ios" && value.voipToken)),
          )
          .refine(
            (value) => !value.voipAppId || (value.platform === "ios" && Boolean(value.voipToken)),
          ),
      )
      .output(z.object({ ok: z.literal(true) })),
    registerPush: oc
      // No whitespace: the token store keeps the registering session on the next line.
      .input(
        z.object({
          token: z.string().min(8).max(512).regex(/^\S+$/),
          presentation: z.literal("android_sender").optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    unregisterPush: oc.output(z.object({ ok: z.literal(true) })),
    /**
     * Keeps this phone's live status card of the user's bots at work up to date. `following` is
     * false when the server cannot update the card or no bot is at work, so the app ends it.
     * Omit `token` to check server support before creating a card; this does not follow work.
     */
    followWorkActivity: oc
      .input(
        z.object({
          token: z
            .string()
            .regex(/^[a-fA-F0-9]{64,512}$/)
            .optional(),
        }),
      )
      .output(z.object({ following: z.boolean() })),
    /** The desktop app's token for notifications while it is closed. NOT_FOUND when the server
     * cannot send them. */
    registerDesktopPush: oc
      .input(z.object({ token: z.string().regex(/^[a-fA-F0-9]{64,200}$/) }))
      .output(z.object({ ok: z.literal(true) })),
    /**
     * Lets the server start this phone's live status card when the user's bots get to work from
     * another device. `token` is the phone's token for starting cards, again whenever it changes.
     */
    registerWorkActivityStarts: oc
      .input(z.object({ token: z.string().regex(/^[a-fA-F0-9]{64,512}$/) }))
      .output(z.object({ ok: z.literal(true) })),
  },
  search: {
    query: oc
      .input(
        z
          .object({
            q: z.string().max(SEARCH_QUERY_MAX_LENGTH),
            /** Only hits of this kind, unless a chat is given. */
            kind: SearchHitKindSchema.optional(),
            /** Only messages in this bot's or group's chat, whatever `kind` says. */
            botId: Id.optional(),
            groupId: Id.optional(),
          })
          .refine((input) => !(input.botId && input.groupId), {
            message: "Provide at most one of botId or groupId",
            path: ["botId"],
          }),
      )
      .output(SearchQueryOutputSchema),
  },
  links: {
    /**
     * The site icon for a link's origin as a small data URL, resolved and cached by the server.
     * `retry` means the server was too busy to look; the origin may still have an icon.
     */
    favicon: oc
      // The longest origin: a scheme, a 253-character host name and a port.
      .input(z.object({ origin: z.string().max("https://".length + 253 + ":65535".length) }))
      .output(z.object({ icon: z.string().nullable(), retry: z.boolean().optional() })),
  },
  externalConversations: {
    updatePolicy: oc
      .input(UpdateExternalConversationPolicyInput)
      .output(ExternalConversationPolicySchema),
    /** The bots this conversation can answer as; empty when it cannot change bot. */
    botChoices: oc
      .input(externalConversationTarget)
      .output(z.array(z.object({ id: Id, name: z.string() }))),
    /** What the conversation's runs wait on its linking member for; only that member may read it. */
    asks: oc.input(externalConversationTarget).output(ExternalConversationAsksSchema),
    answer: oc
      .input(
        externalConversationTarget
          .extend(answerFields)
          .refine(savesLogin, SAVES_LOGIN)
          .refine(answersOrDismisses, ANSWERS_OR_DISMISSES),
      )
      .output(z.object({ ok: z.literal(true) })),
  },
  dashboard: {
    /** Pending and recently resolved interactive approval/question cards across visible bots. */
    list: oc.input(DashboardListInputSchema).output(DashboardListOutputSchema),
    /** Dismiss/clear a pending interactive card directly from the Dashboard. */
    dismiss: oc.input(DashboardDismissInputSchema).output(DashboardDismissOutputSchema),
  },
};
