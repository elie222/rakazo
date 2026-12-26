import type { PrismaClient } from "@rakazo/db";
import { botChatMutedFor, botChatThreadId } from "@rakazo/db";
import type { ExpoPushProvider } from "../notifications/expo-push.js";
import type { Snapshot, SourceRow, SourceSecrets } from "./state.js";
import { visible } from "./state.js";

export function pendingAlert(state: Snapshot) {
  const now = Date.now();
  return state.items.find((i) => visible(i, now) && !state.notified?.includes(i.id));
}

export async function notifyOwner(
  db: PrismaClient,
  secrets: SourceSecrets,
  push: Pick<ExpoPushProvider, "privateSuggestions">,
  row: SourceRow,
  confirm: (id: string) => Promise<{ expiresAt: number } | null>,
) {
  const { spaceId, userId, botId, generation, id } = row;
  const where = { spaceId, userId, botId, generation, id, paused: false, failed: false };
  const latest = await db.proactiveSource.findFirst({ where });
  const state = latest && (await secrets.snapshot(latest));
  if (!state?.hours) return;
  const user = await db.user.findUnique({ where: { id: userId }, select: { timezone: true } });
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: user?.timezone ?? "UTC",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date()),
  );
  const { start, end } = state.hours;
  if (hour < start || hour >= end) return;
  const item = pendingAlert(state);
  if (!item) return;
  const bot = await db.bot.findUnique({ where: { id: botId }, select: { notifyOnFinish: true } });
  if (!bot || (await botChatMutedFor(db, { botId, userId }, bot))) return;
  const threadId = await botChatThreadId(db, botId, userId);
  if (
    threadId &&
    (await db.threadRead.findFirst({
      where: { threadId, spaceId, userId, snoozedUntil: { gt: new Date() } },
      select: { threadId: true },
    }))
  )
    return;
  const verified = await confirm(item.id);
  if (!verified) return;
  const reserved = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM proactive_sources WHERE id=${id} FOR UPDATE`;
    const current = await tx.proactiveSource.findFirst({ where });
    const snapshot = current && (await secrets.snapshot(current));
    if (
      !snapshot ||
      snapshot.hours?.start !== start ||
      snapshot.hours.end !== end ||
      snapshot.notified?.includes(item.id) ||
      !snapshot.items.some((i) => i.id === item.id && visible(i, Date.now()))
    )
      return false;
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
  if (reserved)
    await push.privateSuggestions({ spaceId, userId, botId, itemId: item.id }, verified.expiresAt);
}
