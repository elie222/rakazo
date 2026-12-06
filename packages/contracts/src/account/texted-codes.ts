import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id, IsoDate } from "../ids.js";

/**
 * Who texted a code, as the phone shows it: a short code or an alphanumeric sender name. A
 * person's number or address is never one.
 */
export const TextedCodeSenderName = z.string().min(2).max(32);

/**
 * On a pending code card: a texted code the relay found but may not type on its own. The card asks
 * whether to use texts from this sender for this site; the code itself is never on the card.
 */
export const AskCodeOffer = z.object({
  sender: TextedCodeSenderName,
  /** The registrable domain of the card's site. */
  site: z.string().max(253),
  receivedAt: IsoDate,
});
export type AskCodeOffer = z.infer<typeof AskCodeOffer>;

/**
 * Why the relay cannot read a text for a pending code card. `computer_busy`: another run used the
 * bot's computer since the login. `adjacency`: the bot did more than sign in before asking.
 * `not_login_bot`: texted codes are typed only for a strict login bot.
 */
export const TEXTED_CODE_CARD_NOTES = ["computer_busy", "adjacency", "not_login_bot"] as const;
export type TextedCodeCardNote = (typeof TEXTED_CODE_CARD_NOTES)[number];

/** Merged into the ask block of `MessageBlock`. Sealed like the rest of the block. */
export const textedCodeAskFields = {
  /** On a pending code card: a texted code is held for the run's user to use or turn down. */
  codeOffer: AskCodeOffer.optional(),
  /** On an answered code card: the code was read from a text, not typed by the person. */
  filledFrom: z.object({ source: z.literal("text") }).optional(),
  codeNote: z.enum(TEXTED_CODE_CARD_NOTES).optional(),
};

/** What an answer writes on a code card besides its answer: where the code came from. */
export type CodeCardAnswer = { filledFrom?: { source: "text" } };

export const TextedCodeSenderSchema = z.object({
  id: Id,
  sender: TextedCodeSenderName,
  site: z.string(),
  createdAt: IsoDate,
});
export type TextedCodeSender = z.infer<typeof TextedCodeSenderSchema>;

/** A relay counts as connected when it asked for work within this long. */
export const TEXTED_CODE_RELAY_CONNECTED_MS = 60_000;

export const TextedCodesStatusSchema = z.object({
  /** A relay is paired and not disconnected. */
  paired: z.boolean(),
  enabled: z.boolean(),
  connected: z.boolean(),
  lastFillAt: IsoDate.nullable(),
  senders: z.array(TextedCodeSenderSchema),
});
export type TextedCodesStatus = z.infer<typeof TextedCodesStatusSchema>;

/** Why a Use tap could not type the held code, for the card to say so. */
export const TEXTED_CODE_OFFER_CONFLICTS = [
  "stale",
  "taken",
  "not_waiting",
  "disabled",
  "gate",
] as const;
export type TextedCodeOfferConflict = (typeof TEXTED_CODE_OFFER_CONFLICTS)[number];

/** The error code a refused Use tap answers with, one per reason. */
export function textedCodeConflictCode(reason: TextedCodeOfferConflict): string {
  return `texted_code_${reason}`;
}

/** The reason behind a refused Use tap's error code, if it is one. */
export function textedCodeConflictOf(code: unknown): TextedCodeOfferConflict | undefined {
  return TEXTED_CODE_OFFER_CONFLICTS.find((reason) => textedCodeConflictCode(reason) === code);
}

const ok = z.object({ ok: z.literal(true) });

/** The `textedCodes` procedures of the account contract. */
export const textedCodesContract = {
  get: oc.output(TextedCodesStatusSchema),
  /** Turning codes on needs a recent identity confirmation. */
  setEnabled: oc.input(z.object({ enabled: z.boolean() })).output(TextedCodesStatusSchema),
  /**
   * Shown once: `tcr1.<relayId>.<requestKey>.<serverKey>`, for the relay's pair command. Needs a
   * recent identity confirmation; replaces any earlier relay.
   */
  createPairing: oc.output(z.object({ pairing: z.string() })),
  disconnect: oc.output(TextedCodesStatusSchema),
  removeSender: oc.input(z.object({ id: Id })).output(TextedCodesStatusSchema),
  /**
   * A code card's offer of a texted code, in a bot's or a group's thread: `use` types it and
   * remembers the sender for the site; otherwise the code is dropped and the card waits.
   */
  answerOffer: oc
    .input(
      z
        .object({
          botId: Id.optional(),
          groupId: Id.optional(),
          runId: Id,
          messageId: Id,
          use: z.boolean(),
        })
        .refine((input) => !input.botId !== !input.groupId, "Pass either botId or groupId"),
    )
    .output(ok),
};

/** Why the server did not use a texted code, as the relay logs it. */
export const TEXTED_CODE_REFUSALS = [
  "disabled",
  "no_card",
  "not_waiting",
  "trigger",
  "shared_space",
  "no_fill",
  "stale",
  "used",
  "delivered",
  "host_mismatch",
  "rate",
  "sender_paired_elsewhere",
  "sensitive",
  "adjacency",
  "computer_busy",
  "not_login_bot",
  "invalid",
] as const;
export type TextedCodeRefusal = (typeof TEXTED_CODE_REFUSALS)[number];

/**
 * One code the relay read from a text, as it posts it; for a text that could approve a payment or
 * an account change (`flags.sensitive`), a notice without the code. `msgRef` is the relay's keyed
 * digest of the text, so each text is used once without the server knowing which it was.
 */
export const TextedCodeDeliverySchema = z
  .strictObject({
    cardId: z.string().regex(/^[\x21-\x7e]{1,128}$/),
    /** Absent from a sensitive text's notice: such a code never leaves the person's device. */
    code: z
      .string()
      .regex(/^[0-9]{4,8}$/)
      .optional(),
    msgRef: z.string().regex(/^[0-9a-f]{64}$/),
    senderId: z.string().min(1).max(32),
    messageTime: z.iso.datetime({ offset: false, precision: 3 }),
    method: z.enum(["origin_bound", "generic"]),
    /** Origin-bound texts only: the host the text names, and the frame's host when it names one. */
    boundHost: z.string().min(1).max(253).optional(),
    iframeHost: z.string().min(1).max(253).optional(),
    flags: z.strictObject({ sensitive: z.boolean() }),
  })
  .refine(
    (delivery) =>
      (delivery.method === "origin_bound"
        ? delivery.boundHost !== undefined
        : delivery.boundHost === undefined && delivery.iframeHost === undefined) &&
      (delivery.code === undefined) === delivery.flags.sensitive,
  );
export type TextedCodeDelivery = z.infer<typeof TextedCodeDeliverySchema>;
