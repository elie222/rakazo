import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import {
  cancelThreadRuns,
  finishThreadStop,
  linkedChatThread,
  ownerStopKey,
  STOPPED_BY_MESSAGE_NOTE,
} from "@rakazo/adapters";
import type { MessagingCommand } from "@rakazo/core";
import { parseMessagingCommand } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  accountPreferencesChangesScope,
  crossSpaceCommunicationAllowed,
  heldMessagingLinkCode,
  normalizeMessagingLinkCode,
  redeemMessagingLinkCode,
  sharedBotMessagingIdentity,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import type { IdentityRow, MessagingInboundDeps } from "./messaging-inbound.js";
import { senderName } from "./messaging-routine-wakes.js";

/**
 * Returns true when the message was a link attempt: exactly a link code, or an unlinked sender's
 * YES to the code held for them. A new address's code only asks the person there to confirm the
 * account it names, as anyone can send someone a deep link carrying their own code; the YES binds.
 * Otherwise the address is now bound to the issuer's chosen bot and a confirmation DM is on its
 * way. An invalid or expired code falls through silently — for linked senders it reads as a
 * normal message, for strangers nothing happens (no oracle, no reply spam).
 */
export async function tryRedeemLinkCode(
  deps: MessagingInboundDeps,
  event: MessagingInboundMessage,
  unlinked = false,
): Promise<boolean> {
  // Carrier SMS/RCS senders can be forged, so never bind an address or confirm a held code from one.
  if (event.senderUnverified) return false;
  const typed = normalizeMessagingLinkCode(event.content);
  const inboundAt = event.sentAt
    ? new Date(Math.min(event.sentAt.getTime(), Date.now()))
    : new Date();
  const held =
    !typed && unlinked && parseMessagingCommand(event.content) === "approve"
      ? await heldMessagingLinkCode(deps.prisma, {
          provider: event.provider,
          address: event.from,
          sentAt: inboundAt,
        })
      : null;
  // A YES sent before the held code's prompt went out links nothing, and is no signup either.
  if (held && !held.code) return true;
  const confirmed = held?.code ?? null;
  const code = typed ?? confirmed;
  if (!code) return false;
  const promptLane = { identityId: null, threadId: event.threadId } as const;
  const redeemed = await redeemMessagingLinkCode(
    deps.prisma,
    {
      code,
      provider: event.provider,
      address: event.from,
      displayName: senderName(event),
      dmThreadId: event.threadId,
      inboundAt,
      spaceId: event.installationSpaceId,
      installationId: event.installationId,
      userId: event.installationUserId,
      confirmed: Boolean(confirmed),
    },
    async (tx, linked) => {
      const bot = await tx.bot.findUnique({
        where: { id: linked.botId },
        select: { name: true },
      });
      await writeConfirmation(
        deps,
        tx,
        { id: linked.identityId },
        linked.confirmationKey,
        `Linked. Messages here now reach "${bot?.name ?? "your agent"}".`,
      );
    },
    async (tx, held) => {
      const user = await tx.user.findUniqueOrThrow({
        where: { id: held.userId },
        select: { email: true },
      });
      const bot = await tx.bot.findUnique({ where: { id: held.botId }, select: { name: true } });
      // Nothing is linked yet, so the prompt answers in the chat the code came from.
      await deps.delivery.recordIn(
        tx,
        promptLane,
        [
          {
            idempotencyKey: held.promptKey,
            kind: "link",
            threadId: event.threadId,
            body: `This connects this chat to the Rakazo account ${maskEmail(user.email)} and the agent "${bot?.name ?? "your agent"}". Reply YES to connect.`,
          },
        ],
        { replace: true },
      );
    },
  );
  if (!redeemed) return false;
  // A real code that could not link now: a link attempt still, never an ordinary message.
  if (redeemed === "refused") return true;
  if (redeemed === "held") {
    await deps.delivery.send([promptLane]);
    return true;
  }
  await Promise.all([
    deps.delivery.send([{ identityId: redeemed.identityId }]),
    deps.events.publishSpaceChange?.(
      accountPreferencesChangesScope(redeemed.userId),
      "preferences",
    ),
  ]);
  return true;
}

/**
 * Enough of an email for its owner to recognise it, and for anyone else to see it is not theirs:
 * `el•r@example.com`.
 */
function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  const local = email.slice(0, at);
  const shown = local.length > 3 ? `${local.slice(0, 2)}•${local.slice(-1)}` : `${local[0] ?? ""}•`;
  return `${shown}${email.slice(at)}`;
}

/**
 * The owner's "stop", an owner command like YES/NO/LEAVE: Stop for their bot's chat, always
 * answered by text. The answer's row, written first, is this delivery's receipt, so a
 * redelivered or concurrent copy finds it and changes nothing.
 */
export async function stopOwnerWork(
  deps: MessagingInboundDeps,
  identity: IdentityRow,
  event: MessagingInboundMessage,
): Promise<void> {
  const thread = await linkedChatThread(deps.prisma, identity);
  if (!thread) throw new Error(`messaging identity ${identity.id} has no thread`);
  const key = ownerStopKey(identity.id, event.handle);
  const target = { kind: "bot", botId: identity.botId, threadId: thread.id } as const;
  const stop = await deps.prisma.$transaction(async (tx) => {
    const receipt = await deps.delivery.recordIn(tx, { identityId: identity.id }, [
      { idempotencyKey: key, kind: "dm", identityId: identity.id, body: "Nothing is running." },
    ]);
    if (receipt.length === 0) return null;
    const stop = await cancelThreadRuns(identity, target, { botId: identity.botId })(tx);
    if (stop.runIds.length) {
      await tx.messagingOutbound.update({
        where: { id: receipt[0]! },
        data: { body: STOPPED_BY_MESSAGE_NOTE },
      });
    }
    return stop;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  await deps.delivery.send([{ identityId: identity.id }]);
  if (stop?.runIds.length) await finishThreadStop(deps, identity, target, stop);
}

/** The newest message this line sent the person, as it stood when their reply arrived. */
export function latestPrompt(deps: MessagingInboundDeps, identity: IdentityRow) {
  return deps.prisma.messagingOutbound.findFirst({
    where: { identityId: identity.id, kind: "dm" },
    orderBy: { createdAt: "desc" },
    select: { idempotencyKey: true, createdAt: true, status: true, providerHandle: true },
  });
}

type LatestPrompt = Awaited<ReturnType<typeof latestPrompt>>;

export const UNVERIFIED_ANSWER_REPLY = "For safety, approve this in the Rakazo app.";

/** How long a channel invite or connection request can be answered by text. */
const TEXT_ANSWER_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The one request a bare YES or NO answers: the request whose prompt was the newest message this
 * line had sent the person when the reply arrived, confirmed delivered within the answer window
 * and still pending. Anything
 * said since, by the bot or the product, makes the reply an ordinary message. So does a newest
 * message that is still on its way or failed: the person may have seen it, so no older prompt may
 * take the reply in its place.
 */
async function answeredRequest(
  deps: MessagingInboundDeps,
  identity: IdentityRow,
  latest: LatestPrompt,
) {
  if (
    latest?.status !== "sent" ||
    latest.providerHandle === null ||
    Date.now() - latest.createdAt.getTime() > TEXT_ANSWER_WINDOW_MS
  ) {
    return null;
  }
  const [kind, first, second] = latest.idempotencyKey.split(":");
  if (kind === "invite" && first && second === identity.id) {
    const membership = await deps.prisma.messagingChannelMember.findFirst({
      where: { channelId: first, identityId: identity.id, status: "invited" },
    });
    return membership ? ({ kind: "channel", membership } as const) : null;
  }
  if (kind === "connect" && first && second === identity.botId) {
    const connection = await deps.prisma.agentConnection.findFirst({
      where: { requesterBotId: first, targetBotId: identity.botId, status: "pending" },
    });
    return connection ? ({ kind: "connection", connection } as const) : null;
  }
  if (kind === "draft" && first && second === identity.id) {
    const draft = await deps.prisma.externalMessage.findFirst({
      where: {
        id: first,
        status: "draft_pending",
        externalConversation: {
          provider: identity.provider,
          botId: identity.botId,
          userId: identity.userId,
        },
      },
      select: { id: true },
    });
    return draft ? ({ kind: "draft", draft } as const) : null;
  }
  return null;
}

async function replyUnverifiedCommand(
  deps: MessagingInboundDeps,
  identity: IdentityRow,
  idempotencyKey: string,
): Promise<void> {
  await deps.prisma.$transaction((tx) =>
    deps.delivery.recordIn(tx, { identityId: identity.id }, [
      {
        idempotencyKey,
        kind: "dm",
        identityId: identity.id,
        body: UNVERIFIED_ANSWER_REPLY,
      },
    ]),
  );
  await deps.delivery.send([{ identityId: identity.id }]);
}

/** Returns true when the command matched a pending item and was handled. */
export async function applyOwnerCommand(
  deps: MessagingInboundDeps,
  identity: IdentityRow,
  command: Exclude<MessagingCommand, "stop">,
  prompt: LatestPrompt,
  senderUnverified = false,
): Promise<boolean> {
  if (command === "leave") {
    const membership = await deps.prisma.messagingChannelMember.findFirst({
      where: { identityId: identity.id, status: "approved" },
      orderBy: { updatedAt: "desc" },
    });
    if (!membership) return false;
    if (senderUnverified) {
      await replyUnverifiedCommand(deps, identity, `command:unverified:leave:${membership.id}`);
      return true;
    }
    // One transaction, so a failed confirmation leaves the membership as it
    // was and a redelivered LEAVE cannot move on to the next group.
    const claimed = await deps.prisma.$transaction(async (tx) => {
      const { count } = await tx.messagingChannelMember.updateMany({
        where: { id: membership.id, status: "approved" },
        data: { status: "left" },
      });
      // State changed under us (e.g. swept out and re-invited): treat the
      // text as a normal message rather than overwriting the newer state.
      if (count === 0) return false;
      await writeConfirmation(
        deps,
        tx,
        identity,
        `command:leave:${membership.id}`,
        "You've left the channel. Your agent will no longer post there. The group chat itself is unchanged.",
      );
      return true;
    });
    if (!claimed) return false;
    await deps.delivery.send([{ identityId: identity.id }]);
    return true;
  }

  const target = await answeredRequest(deps, identity, prompt);
  if (!target) return false;
  // Anyone can text from a forged number over SMS or RCS, so only the app answers the request.
  if (senderUnverified) {
    // Once per request as sent: a later invitation to the same group gets its own reply.
    const targetId =
      target.kind === "channel"
        ? target.membership.id
        : target.kind === "connection"
          ? target.connection.id
          : target.draft.id;
    const id = `${targetId}:${prompt?.providerHandle}`;
    await replyUnverifiedCommand(deps, identity, `command:unverified:${id}`);
    return true;
  }
  const approved = command === "approve";

  if (target.kind === "draft") {
    if (approved) {
      return Boolean(await deps.delivery.approveBusinessDraft?.(target.draft.id, identity));
    }
    const key = `command:decline:draft:${target.draft.id}`;
    const claimed = await deps.prisma.$transaction(async (tx) => {
      const { count } = await tx.externalMessage.updateMany({
        where: { id: target.draft.id, status: "draft_pending" },
        data: { status: "draft_discarded" },
      });
      if (count === 0) return false;
      await writeConfirmation(deps, tx, identity, key, "Draft discarded.");
      return true;
    });
    if (!claimed) return false;
    await deps.delivery.send([{ identityId: identity.id }]);
    return true;
  }

  if (target.kind === "channel") {
    const key = `command:${command}:${target.membership.id}`;
    const claimed = await deps.prisma.$transaction(async (tx) => {
      // The claim holds the membership row lock through commit, so the
      // participant sweep can never interleave with the confirmation write.
      const { count } = await tx.messagingChannelMember.updateMany({
        where: { id: target.membership.id, status: "invited" },
        data: { status: approved ? "approved" : "declined" },
      });
      // Swept out or answered elsewhere since the read: not ours to write.
      if (count === 0) return false;
      await writeConfirmation(
        deps,
        tx,
        identity,
        key,
        approved
          ? "You're in. Your agent will now see and reply to that group."
          : "No problem, your agent will stay out of that group.",
      );
      return true;
    });
    if (!claimed) return false;
    await deps.delivery.send([{ identityId: identity.id }]);
    return true;
  }

  const connectedKey = `command:connected:${target.connection.id}`;
  const rawRequesterIdentity = approved
    ? await sharedBotMessagingIdentity(deps.prisma, target.connection.requesterBotId)
    : null;
  const requesterIdentity =
    rawRequesterIdentity &&
    (await deps.delivery.allowsUnsolicitedDirect?.(rawRequesterIdentity.provider)) !== false
      ? rawRequesterIdentity
      : null;
  const key = `command:${command}:${target.connection.id}`;
  const claimed = await deps.prisma.$transaction(async (tx) => {
    // The claim holds the connection row lock through commit, so a revoke
    // can never interleave with the confirmation writes.
    if (
      approved &&
      !(await crossSpaceCommunicationAllowed(tx, target.connection.requesterBotId, identity.botId))
    )
      return false;
    const { count } = await tx.agentConnection.updateMany({
      where: { id: target.connection.id, status: "pending" },
      data: { status: approved ? "approved" : "declined" },
    });
    // Revoked or answered elsewhere since the read: not ours to write.
    if (count === 0) return false;
    const confirmations = [
      {
        identity,
        key,
        body: approved
          ? "Connection approved. Your agents can now message each other."
          : "Connection declined.",
      },
      ...(requesterIdentity
        ? [
            {
              identity: requesterIdentity,
              key: connectedKey,
              body: "Your connection request was accepted. Your agents can now message each other.",
            },
          ]
        : []),
    ];
    // In one order every writer agrees on, so two answers cannot deadlock on the two chats.
    for (const confirmation of confirmations.toSorted((a, b) =>
      a.identity.id.localeCompare(b.identity.id),
    ))
      await writeConfirmation(deps, tx, confirmation.identity, confirmation.key, confirmation.body);
    return true;
  });
  if (!claimed) return false;
  await deps.delivery.send([
    { identityId: identity.id },
    ...(requesterIdentity ? [{ identityId: requesterIdentity.id }] : []),
  ]);
  return true;
}

/** Replaces the prior cycle's row, which would otherwise suppress the new confirmation. */
async function writeConfirmation(
  deps: Pick<MessagingInboundDeps, "delivery">,
  tx: Prisma.TransactionClient,
  identity: { id: string },
  key: string,
  body: string,
): Promise<void> {
  await deps.delivery.recordIn(
    tx,
    { identityId: identity.id },
    [{ idempotencyKey: key, kind: "dm", identityId: identity.id, body }],
    { replace: true },
  );
}
