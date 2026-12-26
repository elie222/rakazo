import type { Prisma, PrismaClient } from "@rakazo/db";
import { botChatThreadId, mutedFor } from "@rakazo/db";
import type { ExpoPushProvider } from "../notifications/expo-push.js";
import type { Snapshot, SourceRow, SourceSecrets } from "./state.js";
import { visible } from "./state.js";

export function pendingAlerts(state: Snapshot) {
  const now = Date.now();
  return state.items.filter((i) => visible(i, now) && !state.notified?.includes(i.id));
}

async function alertsAllowed(
  db: Prisma.TransactionClient,
  { spaceId, userId, botId }: SourceRow,
  { start, end }: NonNullable<Snapshot["hours"]>,
) {
  const bot = await db.bot.findUnique({ where: { id: botId }, select: { notifyOnFinish: true } });
  if (!bot) return false;
  const threadId = await botChatThreadId(db, botId, userId);
  const read = threadId
    ? await db.threadRead.findFirst({
        where: { threadId, spaceId, userId },
        select: { muted: true, snoozedUntil: true },
      })
    : null;
  if (
    mutedFor({ reads: read ? [read] : [] }, bot) ||
    (read?.snoozedUntil && read.snoozedUntil > new Date())
  )
    return false;
  const user = await db.user.findUnique({ where: { id: userId }, select: { timezone: true } });
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: user?.timezone ?? "UTC",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date()),
  );
  return hour >= start && hour < end;
}

export async function notifyOwner(
  db: PrismaClient,
  secrets: SourceSecrets,
  push: Pick<ExpoPushProvider, "privateSuggestions">,
  row: SourceRow,
  confirm: (id: string) => Promise<{ id: string; expiresAt: number } | null>,
) {
  const { spaceId, userId, botId, generation, id } = row;
  const where = { spaceId, userId, botId, generation, id, paused: false, failed: false };
  const state = await secrets.snapshot(row);
  if (!state?.hours) return;
  const { start, end } = state.hours;
  const candidates = pendingAlerts(state);
  if (!candidates.length || !(await alertsAllowed(db, row, state.hours))) return;
  let verified: Awaited<ReturnType<typeof confirm>> = null;
  for (const item of candidates) {
    verified = await confirm(item.id);
    if (verified) break;
    // Only skip a withdrawn suggestion. A failed read must stop the attempt.
    const latest = await db.proactiveSource.findFirst({ where });
    const fresh = latest && (await secrets.snapshot(latest));
    if (
      fresh?.hours?.start !== start ||
      fresh.hours.end !== end ||
      fresh.items.some((i) => i.id === item.id)
    )
      return;
  }
  if (!verified) return;
  const { id: itemId, expiresAt } = verified;
  const reserved = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM proactive_sources WHERE id=${id} FOR UPDATE`;
    const current = await tx.proactiveSource.findFirst({ where });
    const snapshot = current && (await secrets.snapshot(current));
    if (
      !snapshot ||
      snapshot.hours?.start !== start ||
      snapshot.hours.end !== end ||
      snapshot.notified?.includes(itemId) ||
      !snapshot.items.some((i) => i.id === itemId && visible(i, Date.now()))
    )
      return false;
    // The window can close or the owner can mute the chat during confirmation.
    if (!(await alertsAllowed(tx, row, snapshot.hours))) return false;
    const now = new Date();
    const claimed = await tx.$queryRaw<
      unknown[]
    >`INSERT INTO proactive_usage ("spaceId","userId",day,reviews,"lastAlertAt")
 VALUES (${spaceId},${userId},${now.toISOString().slice(0, 10)},0,${now})
 ON CONFLICT ("spaceId","userId") DO UPDATE SET "lastAlertAt"=EXCLUDED."lastAlertAt"
 WHERE proactive_usage."lastAlertAt" IS NULL OR proactive_usage."lastAlertAt"<=${new Date(now.getTime() - 3600000)}
 RETURNING 1`;
    if (!claimed.length) return false;
    snapshot.notified = snapshot.items.filter((i) => visible(i, Date.now())).map((i) => i.id);
    await tx.proactiveSource.update({
      where: { id },
      data: { sealedState: await secrets.seal(row, snapshot) },
    });
    return true;
  });
  if (reserved) await push.privateSuggestions({ spaceId, userId, botId, itemId }, expiresAt);
}
