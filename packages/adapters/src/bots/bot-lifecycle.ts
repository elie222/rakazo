import type {
  AgentHomeStore,
  ArtifactStore,
  JobPublisher,
  SandboxProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystemInTransaction } from "@rakazo/db";
import type { MeetingCalendarService } from "../meetings/calendar/calendar-service.js";
import type { MeetingService } from "../meetings/meeting-service.js";
import type { MemoryProviderResolver } from "../memory/memory-provider-factory.js";

export type BotLifecycleDeps = {
  meetingCalendar?: Pick<MeetingCalendarService, "prepareCalendarCleanup">;
  meetings?: Pick<MeetingService, "recordBotRetirements" | "retireDeletedBotSessions">;
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  jobs: JobPublisher;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  dataDir?: string;
  memoryProviders?: MemoryProviderResolver;
  artifacts?: ArtifactStore;
  /** Removes deleted page links' sealed tokens from a remote secret store. */
  secretStore?: Pick<SecretStore, "delete">;
  messagingInstallations?: {
    removeForBot(bot: { id: string; spaceId: string; userId: string }): Promise<void>;
  };
};

export type LifecycleBot = {
  id: string;
  spaceId: string;
  name: string;
  userId: string;
  archivedAt: Date | null;
  computerId?: string | null;
  webhookSecretId?: string | null;
};

/** Called with the bot locked. A restore must never reactivate a whole calendar. */
export async function releaseCalendarAutoJoin(
  tx: Prisma.TransactionClient,
  botId: string,
  deps: Pick<BotLifecycleDeps, "meetingCalendar" | "jobs">,
) {
  const removed = await runAsSystemInTransaction(
    tx,
    "release auto-join on all members' calendars",
    () =>
      tx.$queryRaw<{ connectionId: string }[]>`
      DELETE FROM meeting_calendar_rules WHERE "botId" = ${botId} AND scope = 'calendar'
      RETURNING "connectionId"
    `,
  );
  if (!removed.length) return;
  const ids = removed.map(({ connectionId }) => connectionId);
  if (deps.meetingCalendar) return deps.meetingCalendar.prepareCalendarCleanup(tx, ids);
  // The provider can be temporarily disabled. Keep cleanup durable until it returns.
  await deps.jobs.enqueueManyIn(
    tx,
    ids.map((connectionId) => ({
      name: "meeting.calendar-sync" as const,
      payload: { connectionId },
      queueName: `meeting-calendar:${connectionId}`,
      replaceKey: `meeting-calendar:retire:${connectionId}`,
    })),
  );
}
