import type { NotificationMessage } from "@rakazo/adapter-kit";
import { createRunSecretWriter, persistPreparedSecret, wakeRun } from "@rakazo/adapters";
import type {
  Actor,
  AskCodeOffer,
  TextedCodeDelivery,
  TextedCodeOfferConflict,
  TextedCodeRefusal,
} from "@rakazo/contracts";
import { TextedCodeDeliverySchema } from "@rakazo/contracts";
import type { AnswerRunInput, Prisma, RunSecretWriter } from "@rakazo/db";
import {
  answerRunInput,
  isUniqueViolation,
  recordSecurityEvent,
  runAsSystem,
  runCodeOfferKind,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import type { CardRef, CheckedCard, RelayRow, TextedCodeDeps } from "./texted-code-gates.js";
import {
  armedWindows,
  checkCard,
  codeSite,
  FILLS_PER_HOUR,
  fillsThisHour,
  lockedCheck,
  noteCard,
  senderKey,
  updateCodeAsk,
} from "./texted-code-gates.js";

/** How far a text's time may run ahead of this server's clock. */
const MESSAGE_CLOCK_SKEW_MS = 30_000;
/** Used texts are remembered this long; the cards they went to are long closed by then. */
const USE_RETENTION_MS = 24 * 60 * 60_000;

/** The held code behind a card's offer. */
const HeldCode = z.object({
  cardId: z.string(),
  code: z.string(),
  sender: z.string(),
  site: z.string(),
  msgRef: z.string(),
});
type HeldCode = z.infer<typeof HeldCode>;

type DeliveryResult =
  | { status: "filled" | "offered" }
  | { status: "refused"; reason: TextedCodeRefusal };

type Target = CheckedCard["card"] & {
  site: string;
  sender: string;
  /** The sender as remembered senders name it. */
  senderKey: string;
  code: string;
  receivedAt: string;
};

/** The relay's code no longer passes its gates inside the answer; nothing of the answer is kept. */
class CodeRefusedError extends Error {
  constructor() {
    super("The texted code no longer fits this card");
    this.name = "CodeRefusedError";
  }
}

/**
 * Settle one texted code from the person's relay: type it into the card when every gate allows,
 * else hold it and ask the person, else leave the card for them. The code never leaves the answer
 * path and the held offer; nothing logged, audited or pushed carries it.
 */
export async function deliverTextedCode(
  deps: TextedCodeDeps,
  relay: RelayRow,
  body: unknown,
  /** This server's clock minus the relay's, from the request's signed timestamp. */
  skewMs = 0,
): Promise<DeliveryResult> {
  const now = deps.now?.() ?? new Date();
  const refused = async (reason: TextedCodeRefusal, runId?: string): Promise<DeliveryResult> => {
    await recordSecurityEvent({
      type: "texted_code.refused",
      userId: relay.userId,
      metadata: { reason, runId },
    });
    return { status: "refused", reason };
  };
  await deps.prisma.textedCodeUse.deleteMany({
    where: { usedAt: { lt: new Date(now.getTime() - USE_RETENTION_MS) } },
  });
  if (!relay.enabled) return refused("disabled");
  const delivery = TextedCodeDeliverySchema.safeParse(body).data;
  const sender = delivery && senderKey(delivery.senderId);
  if (!delivery || !sender) return refused("invalid");
  const checked = await checkCard(deps.prisma, relay.userId, delivery.cardId, now, "relay");
  if ("refused" in checked) {
    const { note } = checked;
    if (note && note.was !== note.now) await noteCard(deps, note.card, note.now);
    return refused(checked.refused, note?.card.runId);
  }
  const { card, fill } = checked;
  // The text's time on this server's clock.
  const messageTime = new Date(Date.parse(delivery.messageTime) + skewMs);
  if (messageTime < fill.filledAt || messageTime.getTime() > now.getTime() + MESSAGE_CLOCK_SKEW_MS)
    return refused("stale", card.runId);
  if (await deps.prisma.textedCodeUse.findUnique({ where: { msgRef: delivery.msgRef } }))
    return refused("used", card.runId);
  const host = new URL(card.origin).hostname;
  if (
    delivery.method === "origin_bound" &&
    (delivery.boundHost !== host || (delivery.iframeHost ?? host) !== host)
  )
    return refused("host_mismatch", card.runId);
  // A text that could approve a payment, a new device or a reset is only ever read by the person:
  // its code never left their device, and the text is spent so nothing sends it again. The card
  // stays open, for the person or for the sign-in text that follows.
  if (delivery.flags.sensitive) {
    try {
      await deps.prisma.textedCodeUse.create({
        data: { msgRef: delivery.msgRef, relayId: relay.id, userId: relay.userId, usedAt: now },
      });
    } catch (error) {
      if (isUniqueViolation(error)) return refused("used", card.runId);
      throw error;
    }
    return refused("sensitive", card.runId);
  }
  const code = delivery.code;
  if (!code) return refused("invalid", card.runId);
  if ((await fillsThisHour(deps.prisma, relay.userId, now)) >= FILLS_PER_HOUR)
    return refused("rate", card.runId);
  const site = codeSite(card.origin);
  const known = await deps.prisma.textedCodeSender.findMany({
    where: { userId: relay.userId, sender },
    select: { site: true },
  });
  const target: Target = {
    ...card,
    site,
    sender: delivery.senderId,
    senderKey: sender,
    code,
    receivedAt: messageTime.toISOString(),
  };
  try {
    // A second open card could be another run racing this one, so nothing is typed alone. The
    // fill checks again inside its transaction, and offers instead if that changed.
    const result =
      (delivery.method === "origin_bound" || known.some((entry) => entry.site === site)) &&
      (await soleWindow(deps, deps.prisma, relay, card.messageId, now))
        ? await fillFromRelay(deps, relay, target, delivery, now)
        : "ambiguous";
    if (result === "filled") {
      await recordSecurityEvent({
        type: "texted_code.filled",
        userId: relay.userId,
        spaceId: card.spaceId,
        metadata: { runId: card.runId, site, method: delivery.method, via: "relay" },
      });
      await pushToOwner(deps, relay.userId, card, {
        kind: "completion",
        title: "Code filled from a text",
        body: `Filled a code from ${delivery.senderId} on ${site}`,
      });
      return { status: "filled" };
    }
    if (result !== "ambiguous") return refused(result, card.runId);
    // A sender already remembered for one site never asks to be remembered for another.
    if (known.some((entry) => entry.site !== site))
      return refused("sender_paired_elsewhere", card.runId);
    const offered = await offerCode(deps, relay, target, delivery, now);
    if (offered !== "offered") return refused(offered, card.runId);
  } catch (error) {
    // The same text or card was taken by a delivery that committed first.
    if (isUniqueViolation(error)) return refused("used", card.runId);
    throw error;
  }
  await recordSecurityEvent({
    type: "texted_code.offered",
    userId: relay.userId,
    spaceId: card.spaceId,
    metadata: { runId: card.runId, site },
  });
  await pushToOwner(deps, relay.userId, card, {
    kind: "help",
    title: "Use a texted code?",
    body: `Use texts from ${delivery.senderId} for ${site}?`,
  });
  return { status: "offered" };
}

/** This card is the only one the person's relay may read texts for right now. */
async function soleWindow(
  deps: TextedCodeDeps,
  db: Prisma.TransactionClient,
  relay: RelayRow,
  cardId: string,
  now: Date,
  answering = false,
): Promise<boolean> {
  const windows = await armedWindows(deps, db, relay, now, {
    answeringCardId: answering ? cardId : undefined,
  });
  return windows?.length === 1 && windows[0]?.cardId === cardId;
}

async function fillFromRelay(
  deps: TextedCodeDeps,
  relay: RelayRow,
  card: Target,
  delivery: TextedCodeDelivery,
  now: Date,
): Promise<"filled" | "ambiguous" | TextedCodeRefusal> {
  let refusal: TextedCodeRefusal | "ambiguous" = "not_waiting";
  const answered = await answerFromText(
    deps,
    {
      spaceId: card.spaceId,
      threadId: card.threadId,
      runId: card.runId,
      messageId: card.messageId,
      // The relay answers for its owner, who must be the run's user (checked again below).
      answeredByUserId: relay.userId,
      answer: card.code,
    },
    async (tx) => {
      const checked = await lockedCheck(deps, tx, relay.userId, card.messageId, now, "relay", {
        relayId: relay.id,
        answering: true,
      });
      if ("refused" in checked) {
        refusal = checked.refused;
        return false;
      }
      if (await tx.textedCodeUse.findUnique({ where: { msgRef: delivery.msgRef } })) {
        refusal = "used";
        return false;
      }
      // Still the only open card, with the person's relay row locked.
      if (!(await soleWindow(deps, tx, relay, card.messageId, now, true))) {
        refusal = "ambiguous";
        return false;
      }
      const consumed = await tx.runLoginFill.updateMany({
        where: { id: checked.fill.id, consumedAt: null },
        data: { consumedAt: now },
      });
      if (consumed.count !== 1) return false;
      await tx.textedCodeUse.create({
        data: {
          msgRef: delivery.msgRef,
          cardId: card.messageId,
          relayId: relay.id,
          userId: relay.userId,
          usedAt: now,
          filledAt: now,
        },
      });
      return true;
    },
  );
  if (!answered) return refusal;
  await afterFill(deps, relay.userId, card.runId, now);
  return "filled";
}

/**
 * Answers a code card with a texted code, as the run's user, through the ordinary answer path. Its
 * secret writer runs `check` in the answer's transaction, where the code is stored, so no path types
 * the code unchecked, and marks the card as filled from a text.
 */
async function answerFromText(
  deps: TextedCodeDeps,
  answer: AnswerRunInput,
  check: (tx: Prisma.TransactionClient) => Promise<boolean>,
): Promise<boolean> {
  const inner = createRunSecretWriter(deps.secrets, { fromText: true });
  const writer: RunSecretWriter = {
    withPrepared: (prisma, input, commit) =>
      inner.withPrepared!(prisma, input, (prepared) =>
        commit({
          ...prepared,
          async store(value) {
            if (!value.oneTimeCode || !(await check(value.tx))) throw new CodeRefusedError();
            await prepared.store(value);
            return { filledFrom: { source: "text" } };
          },
        }),
      ),
    store: (value) => inner.store(value),
  };
  try {
    if (!(await answerRunInput(deps.prisma, answer, undefined, writer))) return false;
  } catch (error) {
    if (error instanceof CodeRefusedError) return false;
    throw error;
  }
  const thread = await deps.prisma.thread.findUnique({
    where: { id: answer.threadId },
    select: { nextEventSeq: true },
  });
  if (thread) await deps.events.notify(answer.threadId, thread.nextEventSeq - 1);
  await deps.events.publishSpaceChange?.(answer.spaceId, "runs");
  return true;
}

async function offerCode(
  deps: TextedCodeDeps,
  relay: RelayRow,
  card: Target,
  delivery: TextedCodeDelivery,
  now: Date,
): Promise<"offered" | TextedCodeRefusal> {
  const held = await deps.secrets.put(
    JSON.stringify({
      cardId: card.messageId,
      code: card.code,
      sender: card.sender,
      site: card.site,
      msgRef: delivery.msgRef,
    } satisfies HeldCode),
    {
      operationId: card.runId,
      traceId: card.runId,
      userId: relay.userId,
      spaceId: card.spaceId,
      botId: card.botId,
      signal: new AbortController().signal,
    },
    { ephemeral: true },
  );
  const committed = await persistPreparedSecret(deps.prisma, deps.secrets, held, () =>
    deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${card.threadId} FOR UPDATE`;
      const checked = await lockedCheck(deps, tx, relay.userId, card.messageId, now, "relay", {
        relayId: relay.id,
      });
      if ("refused" in checked) return checked.refused;
      if (await tx.textedCodeUse.findUnique({ where: { msgRef: delivery.msgRef } })) return "used";
      // Again with the relay row locked: no Use tap remembered the sender elsewhere meanwhile.
      if (
        await tx.textedCodeSender.findFirst({
          where: { userId: relay.userId, sender: card.senderKey, site: { not: card.site } },
          select: { id: true },
        })
      )
        return "sender_paired_elsewhere";
      await tx.textedCodeUse.create({
        data: {
          msgRef: delivery.msgRef,
          cardId: card.messageId,
          relayId: relay.id,
          userId: relay.userId,
          usedAt: now,
        },
      });
      const scope = { userId: relay.userId, spaceId: card.spaceId };
      await tx.secret.deleteMany({ where: { ...scope, kind: runCodeOfferKind(card.runId) } });
      await tx.secret.create({
        data: {
          id: held.id,
          ...scope,
          kind: runCodeOfferKind(card.runId),
          ciphertext: held.ciphertext,
        },
      });
      const codeOffer: AskCodeOffer = {
        sender: card.sender,
        site: card.site,
        receivedAt: card.receivedAt,
      };
      return (
        (await updateCodeAsk(tx, card, ({ codeNote: _cleared, ...ask }) => ({
          ...ask,
          codeOffer,
        }))) ?? "not_waiting"
      );
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
  if (typeof committed === "string") return committed;
  await deps.events.notify(card.threadId, committed.seq);
  return "offered";
}

async function afterFill(deps: TextedCodeDeps, userId: string, runId: string, now: Date) {
  // The answer and queued run are durable; the reconciler repairs a missed immediate wake.
  await wakeRun(deps.jobs, runId);
  await deps.prisma.textedCodeRelay.updateMany({ where: { userId }, data: { lastFillAt: now } });
}

/** How a refused gate reads on the card. */
function offerConflict(refusal: TextedCodeRefusal): TextedCodeOfferConflict {
  if (refusal === "stale" || refusal === "disabled" || refusal === "rate") return refusal;
  if (refusal === "not_waiting" || refusal === "no_card") return "not_waiting";
  if (refusal === "delivered" || refusal === "used") return "taken";
  return "gate";
}

/**
 * The person's answer to a card's offer. Use types the held code, after the same gates, and
 * remembers the sender for the site; Not now drops the code, and the card waits for them as before.
 * Returns why it could not, for the card to say.
 */
export async function answerCodeOffer(
  deps: TextedCodeDeps,
  actor: Actor,
  input: { threadId: string; runId: string; messageId: string; use: boolean },
): Promise<true | TextedCodeOfferConflict> {
  const now = deps.now?.() ?? new Date();
  const scope = { userId: actor.userId, spaceId: actor.spaceId };
  const row = await deps.prisma.secret.findFirst({
    where: { ...scope, kind: runCodeOfferKind(input.runId) },
    select: { id: true, ciphertext: true },
  });
  const held = row
    ? HeldCode.safeParse(JSON.parse(await deps.secrets.load(row.ciphertext, row.id))).data
    : undefined;
  if (!held || held.cardId !== input.messageId) return "not_waiting";
  if (!input.use) return (await dismissOffer(deps, actor, input)) || "not_waiting";
  let remembered = false;
  // Set by the answer's check, which runs inside the answer below.
  let conflict = "taken" as TextedCodeOfferConflict;
  const answered = await answerFromText(
    deps,
    {
      spaceId: actor.spaceId,
      threadId: input.threadId,
      runId: input.runId,
      messageId: input.messageId,
      answeredByUserId: actor.userId,
      answer: held.code,
    },
    async (tx) => {
      const checked = await lockedCheck(deps, tx, actor.userId, input.messageId, now, "tap", {
        answering: true,
      });
      if ("refused" in checked || checked.card.runId !== input.runId) {
        conflict = "refused" in checked ? offerConflict(checked.refused) : "not_waiting";
        return false;
      }
      const use = await tx.textedCodeUse.findFirst({
        where: { cardId: input.messageId, msgRef: held.msgRef, filledAt: null },
        select: { id: true },
      });
      const consumed = await tx.runLoginFill.updateMany({
        where: { id: checked.fill.id, consumedAt: null },
        data: { consumedAt: now },
      });
      if (!use || consumed.count !== 1) return false;
      await tx.textedCodeUse.update({ where: { id: use.id }, data: { filledAt: now } });
      const sender = senderKey(held.sender);
      // A sender stays remembered for one site, so its texts never ask about another.
      if (
        sender &&
        !(await tx.textedCodeSender.findFirst({ where: { userId: actor.userId, sender } }))
      ) {
        await tx.textedCodeSender.create({
          data: { userId: actor.userId, sender, site: held.site },
        });
        remembered = true;
      }
      return true;
    },
  );
  if (!answered) {
    // An offer no later tap could use leaves the card, which waits for the person as before.
    if (conflict !== "rate") await dismissOffer(deps, actor, input);
    return conflict;
  }
  await afterFill(deps, actor.userId, input.runId, now);
  await recordSecurityEvent({
    type: "texted_code.filled",
    userId: actor.userId,
    spaceId: actor.spaceId,
    metadata: { runId: input.runId, site: held.site, method: "generic", via: "tap" },
  });
  if (remembered)
    await recordSecurityEvent({
      type: "texted_code.sender.added",
      userId: actor.userId,
      spaceId: actor.spaceId,
      metadata: { site: held.site },
    });
  return true;
}

/** Texted codes left in Labs: the relay is switched off, and the codes it held go. */
export async function switchOffTextedCodes(
  deps: TextedCodeDeps,
  actor: Pick<Actor, "userId" | "spaceId">,
) {
  const changed = await deps.prisma.textedCodeRelay.updateMany({
    where: { userId: actor.userId, enabled: true },
    data: { enabled: false },
  });
  if (!changed.count) return;
  await deps.events.notifyCodeCard?.(actor.userId);
  const dropped = await dropHeldCodes(deps, actor.userId);
  await recordSecurityEvent({
    type: "texted_code.relay.enabled_changed",
    userId: actor.userId,
    spaceId: actor.spaceId,
    metadata: { enabled: false, dropped },
  });
}

/**
 * Switching the relay off, pairing again or disconnecting drops every code it holds for the
 * person's cards, and their offers, in every Space: nothing a relay read before is used later.
 */
export async function dropHeldCodes(deps: TextedCodeDeps, userId: string): Promise<number> {
  return runAsSystem("drop a person's held texted codes", async () => {
    const offered = await deps.prisma.textedCodeUse.findMany({
      where: { userId, filledAt: null, cardId: { not: null } },
      select: { cardId: true },
    });
    let dropped = 0;
    for (const { cardId } of offered) {
      if (!cardId) continue;
      const message = await deps.prisma.message.findFirst({
        where: { id: cardId, role: "bot", runId: { not: null } },
        select: { threadId: true, runId: true, thread: { select: { spaceId: true } } },
      });
      if (!message?.runId) continue;
      const committed = await dismissOffer(
        deps,
        { userId, spaceId: message.thread.spaceId },
        { threadId: message.threadId, runId: message.runId, messageId: cardId },
      );
      if (committed) dropped += 1;
    }
    return dropped;
  });
}

async function dismissOffer(
  deps: TextedCodeDeps,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: { threadId: string; runId: string; messageId: string },
): Promise<boolean> {
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    await tx.secret.deleteMany({
      where: { userId: actor.userId, spaceId: actor.spaceId, kind: runCodeOfferKind(input.runId) },
    });
    const message = await tx.message.findFirst({
      where: { id: input.messageId, threadId: input.threadId, runId: input.runId, role: "bot" },
      select: { botId: true },
    });
    if (!message?.botId) return null;
    const card: CardRef = { ...input, spaceId: actor.spaceId, botId: message.botId };
    return updateCodeAsk(tx, card, ({ codeOffer, ...ask }) => (codeOffer ? ask : null));
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (!committed) return false;
  await deps.events.notify(input.threadId, committed.seq);
  return true;
}

/** Every fill and offer reaches the person, in an open app and as a push, without the code. */
async function pushToOwner(
  deps: TextedCodeDeps,
  userId: string,
  card: CardRef,
  message: Pick<NotificationMessage, "kind" | "title" | "body">,
) {
  const thread = await deps.prisma.thread.findUnique({
    where: { id: card.threadId },
    select: { groupId: true },
  });
  const target = {
    botId: card.botId,
    threadId: card.threadId,
    ...(thread?.groupId ? { groupId: thread.groupId } : {}),
  };
  await bestEffort(
    "texted code chat alert",
    deps.events.publishChatAlert?.(userId, { ...message, ...target, spaceId: card.spaceId }),
  );
  await bestEffort(
    "texted code notification",
    deps.notifications?.send(
      { ...message, ...target },
      {
        operationId: "notify",
        traceId: card.botId,
        spaceId: card.spaceId,
        userId,
        botId: card.botId,
        signal: new AbortController().signal,
      },
    ),
  );
}
