import type { JobPublisher, NotificationProvider, SecretStore } from "@rakazo/adapter-kit";
import { strictLoginBotAttested } from "@rakazo/adapters";
import type {
  LabFeature,
  MessageBlock,
  TextedCodeCardNote,
  TextedCodeRefusal,
} from "@rakazo/contracts";
import { hasLab } from "@rakazo/contracts";
import { isSecretAskBlock } from "@rakazo/core";
import { hostSite } from "@rakazo/core/egress";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  CODE_CARD_OPEN_MS,
  changeMessageBlocks,
  FILL_TO_CODE_CARD_MS,
  pendingAskIn,
  spaceIsShared,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { loginAdjacent } from "./login-adjacency.js";

/** Nothing texted this long after the login fill is looked for. */
const FILL_WINDOW_MS = 15 * 60_000;
/** Codes typed from texts per person per rolling hour, by the relay or a tap. */
export const FILLS_PER_HOUR = 6;
/**
 * Bot messages with an ask scanned for open cards. More than this in ten minutes means a run is
 * flooding the scan, which could hide a card: then nothing is armed, nor typed without the person.
 */
const MAX_SCANNED_MESSAGES = 200;

export type TextedCodeDeps = {
  prisma: PrismaClient;
  secrets: SecretStore;
  events: ThreadEvents;
  jobs: Pick<JobPublisher, "enqueue">;
  notifications?: NotificationProvider;
  env?: { deploymentLabs?: readonly LabFeature[] };
  now?: () => Date;
};

/** Texted codes are a Labs feature: on when the person turned it on, or the deployment did. */
export async function textedCodesOn(
  deps: Pick<TextedCodeDeps, "env">,
  db: Pick<Prisma.TransactionClient, "user">,
  userId: string,
): Promise<boolean> {
  if (deps.env?.deploymentLabs?.includes("texted_codes")) return true;
  const user = await db.user.findUnique({ where: { id: userId }, select: { labs: true } });
  return hasLab(user?.labs, "texted_codes");
}

export type RelayRow = { id: string; userId: string; enabled: boolean };

export type CodeWindow = { cardId: string; origin: string; since: string; until: string };

/**
 * How senders are named: a short code as its digits, an alphanumeric sender name upper-cased.
 * Anything else is a person's number or address, whose texts are never used.
 */
export function senderKey(sender: string): string | undefined {
  const trimmed = sender.trim();
  if (/^[0-9]{3,8}$/.test(trimmed)) return trimmed;
  if (/^[A-Za-z0-9 ._&-]{2,11}$/.test(trimmed) && /[A-Za-z]/.test(trimmed))
    return trimmed.toUpperCase();
  return undefined;
}

/**
 * The site a remembered sender or an offer names: the registrable domain of the card's origin,
 * counting each tenant of a shared host as its own site, else the exact host. A remembered sender
 * still needs a saved login typed on the card's exact origin.
 */
export function codeSite(origin: string): string {
  const host = new URL(origin).hostname;
  return hostSite(host) ?? host;
}

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;
export type CodeAsk = AskBlock & { oneTimeCode: NonNullable<AskBlock["oneTimeCode"]> };

/** The message's pending code request, if its first pending ask is one. */
export function pendingCodeAsk(message: { id: string; blocks: unknown }) {
  const found = pendingAskIn(message);
  if (!found || !isSecretAskBlock(found.ask) || !found.ask.oneTimeCode) return undefined;
  return { entry: found.entry, ask: { ...found.ask, oneTimeCode: found.ask.oneTimeCode } };
}

export type CardRef = {
  messageId: string;
  threadId: string;
  spaceId: string;
  runId: string;
  botId: string;
};

export type CheckedCard = {
  card: CardRef & { createdAt: Date; origin: string };
  fill: { id: string; filledAt: Date };
};

/** A refused gate, with the card to note it on when the card should say why. */
export type Refused = {
  refused: TextedCodeRefusal;
  note?: { card: CardRef; was: TextedCodeCardNote | undefined; now: TextedCodeCardNote };
};

/**
 * Every gate for one code card of `userId` that does not depend on the text. `tap` checks a card
 * whose offer the person is using; otherwise the card must have had no texted code yet. Read-only.
 */
export async function checkCard(
  deps: Pick<TextedCodeDeps, "prisma" | "secrets">,
  db: Prisma.TransactionClient,
  userId: string,
  cardId: string,
  now: Date,
  mode: "relay" | "tap",
  /** Inside the card's own answer, which has just queued the run it resumes. */
  answering = false,
): Promise<CheckedCard | Refused> {
  const message = await db.message.findFirst({
    where: { id: cardId, role: "bot", runId: { not: null } },
    select: { id: true, threadId: true, runId: true, createdAt: true, blocks: true },
  });
  const run = message?.runId
    ? await db.run.findFirst({
        where: { id: message.runId, threadId: message.threadId },
        select: {
          id: true,
          spaceId: true,
          userId: true,
          botId: true,
          status: true,
          trigger: true,
          sourceMessageId: true,
        },
      })
    : null;
  // Another person's card reads as no card, so a relay learns nothing about it.
  if (!message || !run || run.userId !== userId) return { refused: "no_card" };
  const pending = pendingCodeAsk(message);
  if (!pending || run.status !== (answering ? "queued" : "waiting_input"))
    return { refused: "not_waiting" };
  const { ask } = pending;
  if (mode === "tap" ? !ask.codeOffer || ask.filledFrom : ask.codeOffer || ask.filledFrom)
    return { refused: mode === "tap" ? "not_waiting" : "delivered" };
  if (!(await startedByPerson(db, run))) return { refused: "trigger" };
  if (await spaceIsShared(db, run.spaceId)) return { refused: "shared_space" };
  if (message.createdAt.getTime() + CODE_CARD_OPEN_MS < now.getTime()) return { refused: "stale" };
  const origin = ask.oneTimeCode.origin;
  // Only a saved login typed in full, every one of its fields, lets a code follow.
  const fill = await db.runLoginFill.findFirst({
    where: {
      runId: run.id,
      userId: run.userId,
      complete: true,
      consumedAt: null,
      origin,
      filledAt: {
        lte: message.createdAt,
        gte: new Date(message.createdAt.getTime() - FILL_TO_CODE_CARD_MS),
      },
    },
    orderBy: { filledAt: "desc" },
    select: {
      id: true,
      filledAt: true,
      vaultCredentialId: true,
      executionId: true,
      combinedFrom: true,
      computerId: true,
    },
  });
  const saved = fill
    ? await db.vaultCredential.findFirst({
        where: { id: fill.vaultCredentialId, userId: run.userId },
        select: { origin: true, alsoOn: true },
      })
    : null;
  if (!fill || !saved || ![URL.parse(saved.origin)?.origin, ...saved.alsoOn].includes(origin))
    return { refused: "no_fill" };
  const card: CardRef = {
    messageId: message.id,
    threadId: message.threadId,
    spaceId: run.spaceId,
    runId: run.id,
    botId: run.botId,
  };
  const noted = (refused: TextedCodeRefusal & TextedCodeCardNote): Refused => ({
    refused,
    note: { card, was: ask.codeNote, now: refused },
  });
  // Nothing but a couple of clicks between the login and the card, and no other run on the bot's
  // computer until the code is typed.
  const adjacency = await loginAdjacent(
    db,
    { ...fill, runId: run.id, botId: run.botId },
    { messageId: message.id, threadId: message.threadId, createdAt: message.createdAt },
    now,
  );
  if (adjacency) return noted(adjacency);
  // A bot that can run code could read a code back off the page, so only a strict login bot,
  // whose code-capable tools are off on a computer of its own, gets one.
  const attested = await strictLoginBotAttested(
    { prisma: deps.prisma, secretStore: deps.secrets },
    { botId: run.botId, userId: run.userId, spaceId: run.spaceId },
  );
  if (!attested) return noted("not_login_bot");
  const used = await db.textedCodeUse.findUnique({ where: { cardId }, select: { id: true } });
  if (mode === "tap" ? !used : used) return { refused: mode === "tap" ? "no_card" : "delivered" };
  return { card: { ...card, createdAt: message.createdAt, origin }, fill };
}

/**
 * Whether the person started this run themselves: a chat message from them, or a follow-up of
 * one. Anything a schedule, another bot, a group or an outside message started could be steered
 * by someone else.
 */
async function startedByPerson(
  db: Prisma.TransactionClient,
  run: { trigger: string; userId: string; sourceMessageId: string | null },
): Promise<boolean> {
  if (run.trigger === "user") return true;
  if (run.trigger !== "follow_up" || !run.sourceMessageId) return false;
  const source = await db.message.findFirst({
    where: { id: run.sourceMessageId },
    select: { role: true, authorUserId: true },
  });
  return source?.role === "user" && source.authorUserId === run.userId;
}

/**
 * The same gates with the person's relay row locked, inside the transaction that acts on the card:
 * one person's texted codes are settled one at a time, so the rate and single-use checks hold.
 */
export async function lockedCheck(
  deps: Pick<TextedCodeDeps, "prisma" | "secrets" | "env">,
  tx: Prisma.TransactionClient,
  userId: string,
  cardId: string,
  now: Date,
  mode: "relay" | "tap",
  options: { relayId?: string; answering?: boolean } = {},
): Promise<CheckedCard | Refused> {
  await tx.$queryRaw`SELECT id FROM texted_code_relays WHERE "userId" = ${userId} FOR UPDATE`;
  const relay = await tx.textedCodeRelay.findUnique({
    where: { userId },
    select: { id: true, enabled: true, revokedAt: true },
  });
  if (
    !relay?.enabled ||
    relay.revokedAt ||
    (options.relayId && relay.id !== options.relayId) ||
    !(await textedCodesOn(deps, tx, userId))
  )
    return { refused: "disabled" };
  const checked = await checkCard(deps, tx, userId, cardId, now, mode, options.answering);
  if ("refused" in checked) return checked;
  if ((await fillsThisHour(tx, userId, now)) >= FILLS_PER_HOUR) return { refused: "rate" };
  return checked;
}

export function fillsThisHour(db: Prisma.TransactionClient, userId: string, now: Date) {
  return db.textedCodeUse.count({
    where: { userId, filledAt: { gt: new Date(now.getTime() - 60 * 60_000) } },
  });
}

/**
 * The cards this relay may read texts for right now, each with the time span to read; null when
 * there are too many bot messages to tell (MAX_SCANNED_MESSAGES). With `notes`, a card that cannot
 * take a code says why, once.
 */
export async function armedWindows(
  deps: Pick<TextedCodeDeps, "prisma" | "secrets">,
  db: Prisma.TransactionClient,
  relay: RelayRow,
  now: Date,
  options: { answeringCardId?: string; notes?: Pick<TextedCodeDeps, "events"> } = {},
): Promise<CodeWindow[] | null> {
  if (!relay.enabled) return [];
  const fills = await db.runLoginFill.findMany({
    where: {
      userId: relay.userId,
      complete: true,
      consumedAt: null,
      filledAt: { gte: new Date(now.getTime() - FILL_WINDOW_MS) },
    },
    select: { runId: true },
    distinct: ["runId"],
  });
  if (!fills.length) return [];
  // Only messages holding an ask can be cards: other messages, however many, are never read.
  const messages = await db.message.findMany({
    where: {
      runId: { in: fills.map((fill) => fill.runId) },
      role: "bot",
      createdAt: { gte: new Date(now.getTime() - CODE_CARD_OPEN_MS) },
      blocks: { array_contains: [{ kind: "ask" }] },
    },
    select: { id: true, blocks: true },
    orderBy: { createdAt: "desc" },
    take: MAX_SCANNED_MESSAGES + 1,
  });
  if (messages.length > MAX_SCANNED_MESSAGES) return null;
  const windows: CodeWindow[] = [];
  for (const message of messages) {
    const checked = await checkCard(
      deps,
      db,
      relay.userId,
      message.id,
      now,
      "relay",
      message.id === options.answeringCardId,
    );
    if ("refused" in checked) {
      if (options.notes && checked.note && checked.note.was !== checked.note.now)
        await noteCard({ ...deps, ...options.notes }, checked.note.card, checked.note.now);
      continue;
    }
    if (options.notes && pendingCodeAsk(message)?.ask.codeNote)
      await noteCard({ ...deps, ...options.notes }, checked.card, undefined);
    const { card, fill } = checked;
    const until = Math.min(
      card.createdAt.getTime() + CODE_CARD_OPEN_MS,
      fill.filledAt.getTime() + FILL_WINDOW_MS,
    );
    windows.push({
      cardId: card.messageId,
      origin: card.origin,
      since: fill.filledAt.toISOString(),
      until: new Date(until).toISOString(),
    });
  }
  return windows;
}

/**
 * Rewrites a card's pending code ask and tells open apps, inside the caller's transaction, which
 * holds the thread lock. Returns null when the card no longer has one.
 */
export async function updateCodeAsk(
  tx: Prisma.TransactionClient,
  card: CardRef,
  change: (ask: CodeAsk) => AskBlock | null,
): Promise<{ seq: number } | null> {
  const message = await tx.message.findFirst({
    where: { id: card.messageId, threadId: card.threadId, runId: card.runId, role: "bot" },
    select: { id: true, blocks: true },
  });
  const pending = message && pendingCodeAsk(message);
  const next = pending && change(pending.ask);
  if (!message || !pending || !next) return null;
  const edited = changeMessageBlocks(message, (block) => (block === pending.entry ? next : block));
  if (!edited) return null;
  await tx.message.update({ where: { id: card.messageId }, data: { blocks: edited.stored } });
  const event = await appendEventInTransaction(tx, {
    spaceId: card.spaceId,
    threadId: card.threadId,
    botId: card.botId,
    type: "thread.message.updated",
    runId: card.runId,
    payload: { messageId: card.messageId, role: "bot", blocks: edited.blocks },
  });
  return { seq: event.seq };
}

/** Sets or clears a pending code card's note; a card already saying it is left as it is. */
export async function noteCard(
  deps: Pick<TextedCodeDeps, "prisma" | "events">,
  card: CardRef,
  note: TextedCodeCardNote | undefined,
): Promise<void> {
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${card.threadId} FOR UPDATE`;
    return updateCodeAsk(tx, card, (ask) => {
      if (ask.codeNote === note) return null;
      const { codeNote: _was, ...rest } = ask;
      return note ? { ...rest, codeNote: note } : rest;
    });
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (committed) await deps.events.notify(card.threadId, committed.seq);
}
