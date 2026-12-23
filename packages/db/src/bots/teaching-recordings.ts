import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { TeachRecordingEvent, TeachSnapshot } from "@rakazo/core";
import { buildPlaybookFromRecording } from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { runAsSystemInTransaction } from "../database/row-security.js";
import { notifyRealtime } from "../threads/event-stream.js";
import { appendEventInTransaction } from "../threads/events.js";
import { createThreadMessageInTransaction } from "../threads/messages.js";

type TaughtSkillRow = Prisma.TaughtSkillGetPayload<Record<string, never>>;

/**
 * The chat a lesson's cards go to. One taught on a member's own computer always reports to their
 * own chat, whatever the bot's mode is by then, never the bot's shared one.
 */
export async function taughtSkillChatId(
  db: Pick<Prisma.TransactionClient, "thread">,
  skill: { botId: string; memberUserId: string | null },
): Promise<string | null> {
  const thread = skill.memberUserId
    ? await db.thread.findUnique({
        where: {
          memberBotId_memberUserId: { memberBotId: skill.botId, memberUserId: skill.memberUserId },
        },
        select: { id: true },
      })
    : await db.thread.findUnique({ where: { botId: skill.botId }, select: { id: true } });
  return thread?.id ?? null;
}

/**
 * Save a teaching recording as a draft, as stopping it does: its playbook is built from what was
 * recorded, and the stopped event and the draft card commit with it. The caller holds the row
 * lock.
 */
export async function draftTeachingRecordingInTransaction(
  tx: Prisma.TransactionClient,
  skill: TaughtSkillRow,
  input: { spaceId: string; reason: "stopped" | "expired"; stopSnapshot?: TeachSnapshot },
): Promise<{ skill: TaughtSkillRow; stopped: { threadId: string; seq: number } | null }> {
  const stored = (skill.recording ?? {}) as {
    events?: TeachRecordingEvent[];
    snapshots?: TeachSnapshot[];
  };
  const recording = {
    ...stored,
    events: Array.isArray(stored.events) ? [...stored.events] : [],
    snapshots: Array.isArray(stored.snapshots) ? [...stored.snapshots] : [],
  };
  if (input.stopSnapshot) {
    recording.snapshots.push(input.stopSnapshot);
    recording.events.push({
      at: input.stopSnapshot.at,
      kind: "snapshot",
      summary: input.stopSnapshot.summary,
    });
  }
  const playbook = buildPlaybookFromRecording(skill.goal, recording.events, recording.snapshots);
  const updated = await tx.taughtSkill.update({
    where: { id: skill.id },
    data: {
      status: "draft",
      recording: recording as never,
      playbook: playbook as never,
      stoppedAt: new Date(),
    },
  });
  // The stopped event must commit with the status flip; appended afterwards it is lost for
  // good when the process dies in between, because retries see a draft and skip it.
  const threadId = await taughtSkillChatId(tx, skill);
  if (!threadId) return { skill: updated, stopped: null };
  await appendEventInTransaction(tx, {
    spaceId: input.spaceId,
    threadId,
    botId: skill.botId,
    type: "skill.teaching.stopped",
    payload: { skillId: skill.id, reason: input.reason },
  });
  // The draft card posts with the draft, so no way of ending a recording can leave it unposted.
  const name = skill.name || skill.goal.slice(0, 80);
  const blocks: MessageBlock[] = [
    { kind: "skill_draft", skillId: skill.id, name, goal: skill.goal, playbook, status: "draft" },
  ];
  const message = await createThreadMessageInTransaction(tx, { threadId, role: "bot", blocks });
  await appendEventInTransaction(tx, {
    spaceId: input.spaceId,
    threadId,
    botId: skill.botId,
    type: "thread.message.created",
    payload: { messageId: message.id, role: "bot", blocks },
  });
  const drafted = await appendEventInTransaction(tx, {
    spaceId: input.spaceId,
    threadId,
    botId: skill.botId,
    type: "skill.draft.created",
    payload: { skillId: skill.id, name },
  });
  return { skill: updated, stopped: { threadId, seq: drafted.seq } };
}

/**
 * A teaching recording lives exactly as long as the control it was recorded under: ending that
 * lease drafts it. Only recordings bound to this lease id are touched, under their row lock.
 */
export async function draftRecordingsOfLeaseInTransaction(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; leaseId: string },
): Promise<Array<{ skillId: string; threadId: string; seq: number } | { skillId: string }>> {
  // The lease names the lessons. Whoever ends it, such as a bot's archiver, ends a member's
  // lesson on their own computer too, though row security hides it from them.
  return runAsSystemInTransaction(tx, "draft the lessons of an ended lease", async () => {
    const bound = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM taught_skills
      WHERE status = 'recording' AND recording->>'controlLeaseId' = ${input.leaseId}
      FOR UPDATE`;
    const ended = [];
    for (const { id } of bound) {
      const skill = await tx.taughtSkill.findUniqueOrThrow({ where: { id } });
      const { stopped } = await draftTeachingRecordingInTransaction(tx, skill, {
        spaceId: input.spaceId,
        reason: "stopped",
      });
      ended.push(stopped ? { skillId: id, ...stopped } : { skillId: id });
    }
    return ended;
  });
}

/** End the recordings of a lease that maintenance cleared on its own, outside a release. */
export async function draftRecordingsOfLease(
  prisma: PrismaClient,
  input: { spaceId: string; leaseId: string },
  realtime?: RealtimeFanout,
): Promise<string[]> {
  const drafted = await prisma.$transaction((tx) => draftRecordingsOfLeaseInTransaction(tx, input));
  for (const ended of drafted) {
    if ("seq" in ended) await notifyRealtime(realtime, ended.threadId, ended.seq);
  }
  return drafted.map((ended) => ended.skillId);
}
