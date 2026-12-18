import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import type { OutboundLane } from "@rakazo/adapters";
import { isLinkedChat, linkedChatThread, wakeRun } from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import { displayName, sanitizeMessagingLabel } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  accountDeactivated,
  createThreadMessage,
  isSharedBotIdentity,
  SendClaimLostError,
  spacePaused,
} from "@rakazo/db";
import { allowsDirectSignup, droppedWhileDeleting } from "./intake/direct-intake.js";
import type { IdentityRow, MessagingInboundDeps } from "./messaging-inbound.js";
import { wakeMessageRoutines } from "./messaging-routine-wakes.js";

/**
 * How far a roster's platform time may run ahead of the server's clock and still count
 * as the roster's version; further ahead the event applies its membership unversioned.
 */
const ROSTER_TIME_SKEW_MS = 5 * 60_000;

export async function handleChannelEvent(
  deps: MessagingInboundDeps,
  event: MessagingInboundMessage,
): Promise<void> {
  const channelName = event.channelName ? sanitizeMessagingLabel(event.channelName) : null;
  const channel = await deps.prisma.messagingChannel.upsert({
    where: { threadId: event.threadId },
    create: { provider: event.provider, threadId: event.threadId, name: channelName },
    update: channelName ? { name: channelName } : {},
  });

  // Telegram reports departures one service message at a time; a rosterless
  // platform has no sweep, so this delta is the only removal signal. Our own
  // bot leaving ends every membership: nothing more is delivered there. The
  // event itself carries no conversation — no intro, no run — and it runs before
  // member discovery, so a departing sender is never invited or announced.
  if (event.departures) {
    // Leaving the chat ends membership in every conversation of it: forum topics
    // are channels of their own (`<provider>:<chat>:<topic>`) on the same mount.
    const chat = event.threadId.split(":").slice(0, 2).join(":");
    const chatChannels = await deps.prisma.messagingChannel.findMany({
      where: {
        provider: event.provider,
        OR: [{ threadId: chat }, { threadId: { startsWith: `${chat}:` } }],
      },
      select: { id: true },
    });
    // The query includes this channel: its thread id is the chat or one of its topics.
    const channelIds = chatChannels.map((row) => row.id);
    await deps.prisma.messagingChannelMember.updateMany({
      where: event.departures.botLeft
        ? { channelId: { in: channelIds }, status: { in: ["invited", "approved"] } }
        : {
            channelId: { in: channelIds },
            address: { in: event.departures.addresses },
            status: { in: ["invited", "approved"] },
          },
      data: { status: "left" },
    });
    return;
  }

  // A deactivated sender's message does nothing: no invitations, memberships or relays.
  const sender = await deps.prisma.messagingIdentity.findUnique({
    where: { provider_address: { provider: event.provider, address: event.from } },
    select: { userId: true },
  });
  if (sender && (await accountDeactivated(deps.prisma, sender.userId))) return;

  const participants = [...event.participants];
  if (!participants.includes(event.from)) participants.push(event.from);

  // Roster membership changes go with the roster's own version, under the channel's
  // row lock. A webhook retry can deliver a roster older than one a newer event
  // already settled, and without the lock an older handler could pass the version
  // check, pause, and then sweep members the newer roster had just settled. Whichever
  // handler takes the lock first records its roster time — equal times conflict too —
  // and a handler whose roster is not newer than the recorded one changes no
  // membership at all: no sweep, no re-invite, no discovery. Invitations are
  // announced only after the transaction commits.
  // The roster time is the platform's clock, which can run ahead of ours. Within a
  // small skew it stays the version, so ordering and redeliveries behave as usual.
  // Further ahead the time is bogus and the event's roster is distrusted whole, on
  // every delivery alike: it changes no membership — no discovery, no invites, no
  // sweep — and records no time, so it can never settle or unsettle members, and a
  // far-future time can never sit ahead of every later real roster and freeze it.
  const eventRosterAt = event.participants.length > 0 ? event.rosterAt : undefined;
  const rosterTimeRejected =
    eventRosterAt !== undefined && eventRosterAt.getTime() > Date.now() + ROSTER_TIME_SKEW_MS;
  const rosterAt = rosterTimeRejected ? undefined : eventRosterAt;
  const invited: IdentityRow[] = [];
  const invites: OutboundInvite[] = [];
  let hasUnlinked = false;
  await deps.prisma.$transaction(async (tx) => {
    // A rejected time distrusts the event's membership entirely; its message content,
    // if any, still flows below as for any message.
    if (rosterTimeRejected) return;
    await tx.$queryRaw`SELECT id FROM messaging_channels WHERE id = ${channel.id} FOR UPDATE`;
    if (rosterAt) {
      const settled = await tx.messagingChannel.findUniqueOrThrow({
        where: { id: channel.id },
        select: { rosterSeenAt: true },
      });
      if (settled.rosterSeenAt && rosterAt <= settled.rosterSeenAt) return;
      await tx.messagingChannel.update({
        where: { id: channel.id },
        data: { rosterSeenAt: rosterAt },
      });
    }
    for (const address of participants) {
      const linked = await tx.messagingIdentity.findUnique({
        where: { provider_address: { provider: event.provider, address } },
      });
      // A private bot joins no group, so its link counts as none until the bot is shared again;
      // the roster after that attaches it and invites its owner.
      const identity = linked && (await isSharedBotIdentity(tx, linked)) ? linked : null;
      // A paused Space's member keeps their place untouched; a roster after resume updates it.
      if (identity && (await spacePaused(tx, identity.spaceId))) continue;
      const member = await tx.messagingChannelMember.findUnique({
        where: { channelId_address: { channelId: channel.id, address } },
      });
      if (member) {
        // Compare against the current identity, not just null: unlinking
        // deletes the identity row but leaves this FK-free column pointing at
        // the dead id, so a re-link would otherwise never reattach and the
        // member would sit in the channel unreachable by every lookup.
        if (identity && member.identityId !== identity.id) {
          await tx.messagingChannelMember.update({
            where: { id: member.id },
            data: { identityId: identity.id },
          });
          if (member.status === "invited") {
            if (await queueInvite(tx, channel, identity, invites)) invited.push(identity);
          }
        }
        if (member.status === "left") {
          // Back in the group: restart the approval cycle.
          await tx.messagingChannelMember.update({
            where: { id: member.id },
            data: { status: "invited" },
          });
          if (identity) {
            if (await queueInvite(tx, channel, identity, invites)) invited.push(identity);
          }
        }
        if (!identity) hasUnlinked = true;
        continue;
      }
      // Upsert, not create: concurrent group webhooks race on the unique key.
      await tx.messagingChannelMember.upsert({
        where: { channelId_address: { channelId: channel.id, address } },
        create: {
          channelId: channel.id,
          address,
          identityId: identity?.id ?? null,
          status: "invited",
        },
        update: {},
      });
      if (identity) {
        if (await queueInvite(tx, channel, identity, invites)) invited.push(identity);
      } else hasUnlinked = true;
    }

    // Someone removed from the group must stop receiving its content.
    // A webhook without a participants roster says nothing about membership —
    // never sweep on partial data.
    if (event.participants.length > 0) {
      await tx.messagingChannelMember.updateMany({
        where: {
          channelId: channel.id,
          address: { notIn: participants },
          status: { in: ["invited", "approved"] },
        },
        data: { status: "left" },
      });
    }
    // In one order every writer agrees on, so two groups inviting the same people cannot
    // deadlock on their conversations.
    for (const invite of invites.toSorted((a, b) => a.identityId.localeCompare(b.identityId)))
      await deps.delivery.recordIn(tx, { identityId: invite.identityId }, [invite], {
        replace: true,
      });
  });
  for (const identity of invited) await announceInvite(deps, channel, identity);
  if (invites.length > 0)
    await deps.delivery.send(invites.map(({ identityId }) => ({ identityId })));

  if (hasUnlinked && !channel.introPostedAt) {
    const lane: OutboundLane = { identityId: null, threadId: channel.threadId };
    await deps.prisma.$transaction(async (tx) => {
      await deps.delivery.recordIn(tx, lane, [
        {
          idempotencyKey: `intro:${channel.id}`,
          kind: "intro",
          threadId: channel.threadId,
          body: allowsDirectSignup(deps, event)
            ? "Hi. This line hosts Rakazo personal agents. Some people in this group haven't messaged it yet; send any message to this line first if you want your own agent here."
            : "To bring your agent into this group, open Settings → Messaging in Rakazo and follow the steps to link your account.",
        },
      ]);
      await tx.messagingChannel.update({
        where: { id: channel.id },
        data: { introPostedAt: new Date() },
      });
    });
    await deps.delivery.send([lane]);
  }

  // A service message (a pin, a join) carries nothing for a bot to read.
  if (!event.content.trim() && !event.mediaUrl && !event.attachments?.length) return;

  // Only approved owners' bots participate.
  const senderMember = await deps.prisma.messagingChannelMember.findUnique({
    where: { channelId_address: { channelId: channel.id, address: event.from } },
  });
  if (senderMember?.status !== "approved") return;

  const senderIdentity = senderMember.identityId
    ? await deps.prisma.messagingIdentity.findUnique({ where: { id: senderMember.identityId } })
    : null;
  const fromLabel = senderIdentity
    ? await ownerFirstName(deps.prisma, senderIdentity.userId, event.from)
    : event.from;

  const approved = await deps.prisma.messagingChannelMember.findMany({
    where: { channelId: channel.id, status: "approved", identityId: { not: null } },
  });
  const block: MessageBlock = {
    kind: "channel_message",
    provider: event.provider,
    ...(event.transport ? { transport: event.transport } : {}),
    channelId: channel.id,
    fromAddress: event.from,
    fromLabel,
    text: event.content,
    hop: 0,
  };
  const prompt = `[Group "${channel.name ?? "group"}", ${fromLabel}]: ${event.content}`;
  for (const member of approved) {
    const identity = await deps.prisma.messagingIdentity.findUnique({
      where: { id: member.identityId! },
    });
    if (!identity || (await accountDeactivated(deps.prisma, identity.userId))) continue;
    if (await spacePaused(deps.prisma, identity.spaceId)) continue;
    // A group never reaches a private bot: its chats are each one member's own.
    if (!(await isSharedBotIdentity(deps.prisma, identity))) continue;
    const thread = await linkedChatThread(deps.prisma, identity);
    if (!thread || thread.memberUserId) continue;
    const target = {
      spaceId: identity.spaceId,
      userId: identity.userId,
      botId: identity.botId,
      threadId: thread.id,
    };
    // One member's Space being deleted must not keep the message from the others.
    try {
      if (await wakeMessageRoutines(deps, target, event)) continue;
      // Group runs carry only text; a bare photo would start an empty prompt.
      if (!event.content.trim()) continue;

      const sent = await deps.events.sendUserMessage({
        spaceId: identity.spaceId,
        threadId: thread.id,
        botId: identity.botId,
        userId: identity.userId,
        blocks: [block],
        prompt,
        trigger: "messaging",
        clientNonce: `messaging:${event.provider}:${event.handle}`,
        // Read again under the bot's lock: a switch to private chats since then keeps it out.
        claim: (tx) => isLinkedChat(tx, target),
      });
      if (sent.runId) {
        await wakeRun(deps.jobs, sent.runId);
      }
    } catch (error) {
      if (error instanceof SendClaimLostError) continue;
      droppedWhileDeleting(error);
    }
  }
}

type OutboundInvite = { idempotencyKey: string; kind: "dm"; identityId: string; body: string };

/**
 * A returning member restarts the approval cycle, so the invite replaces the prior one, which
 * would otherwise leave them with no prompt to answer.
 */
async function queueInvite(
  db: Pick<PrismaClient, "user">,
  channel: { id: string; name: string | null },
  identity: IdentityRow,
  invites: OutboundInvite[],
): Promise<boolean> {
  // A deactivated person is not invited anywhere.
  if (await accountDeactivated(db, identity.userId)) return false;
  const name = channel.name ?? "a group chat";
  const idempotencyKey = `invite:${channel.id}:${identity.id}`;
  if (invites.some((invite) => invite.idempotencyKey === idempotencyKey)) return true;
  invites.push({
    idempotencyKey,
    kind: "dm",
    identityId: identity.id,
    body: `"${name}" was linked to your Rakazo agent. Reply YES to let your agent join the conversation there, or NO to stay out.`,
  });
  return true;
}

async function announceInvite(
  deps: MessagingInboundDeps,
  channel: { id: string; name: string | null },
  identity: IdentityRow,
): Promise<void> {
  const name = channel.name ?? "a group chat";
  const thread = await linkedChatThread(deps.prisma, identity);
  if (thread) {
    const note = await createThreadMessage(deps.prisma, {
      threadId: thread.id,
      role: "system",
      blocks: [
        {
          kind: "meta",
          text: `You were added to the group chat "${name}". Reply YES in this conversation to join it with your agent.`,
        },
      ],
    });
    await deps.events.notify(thread.id, note.seq);
  }
}

async function ownerFirstName(
  prisma: PrismaClient,
  userId: string,
  fallback: string,
): Promise<string> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  const first = displayName(user?.name, "").split(/\s+/)[0];
  return first ? sanitizeMessagingLabel(first) : fallback;
}
