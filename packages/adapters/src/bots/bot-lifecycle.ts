import type {
  AdapterContext,
  AgentHomeStore,
  ArtifactStore,
  JobPublisher,
  SandboxProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import { stoppedComputer } from "@rakazo/core";
import type { Computer, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { recordComputerRunEnd, runAsSystemInTransaction } from "@rakazo/db";
import { signalComputerStop } from "../computers/computer-status-events.js";
import { checkpointAndStopComputer } from "../computers/computer-workspace.js";
import { toComputerRef } from "../computers/screens/computer-support.js";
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
  retainedUsers: string[] = [],
) {
  const removed = await runAsSystemInTransaction(
    tx,
    "release calendar rules for members losing bot access",
    () =>
      tx.$queryRaw<{ connectionId: string }[]>`
      DELETE FROM meeting_calendar_rules r USING meeting_calendar_connections c
      WHERE r."botId" = ${botId} AND c.id = r."connectionId"
        AND NOT (c."userId" = ANY(${retainedUsers}::text[]))
      RETURNING r."connectionId"
    `,
  );
  if (!removed.length) return;
  const ids = [...new Set(removed.map(({ connectionId }) => connectionId))];
  await runAsSystemInTransaction(
    tx,
    "withdraw future reservations for the retired bot",
    () =>
      tx.$executeRaw`UPDATE meeting_calendar_bookings b SET withdrawn = true
      FROM meeting_sessions s WHERE s.id = b."sessionId" AND s."botId" = ${botId}
        AND b."connectionId" = ANY(${ids}::text[]) AND b."startsAt" > NOW()`,
  );
  if (deps.meetingCalendar) return deps.meetingCalendar.prepareCalendarCleanup(tx, ids);
  // The provider can be temporarily disabled. Keep cleanup durable until it returns.
  await deps.jobs.enqueueManyIn(
    tx,
    ids.map((connectionId) => ({
      name: "meeting.calendar-sync" as const,
      payload: { connectionId },
      queueName: `meeting-calendar:${connectionId}`,
      replaceKey: `meeting-calendar:retire:${connectionId}:${botId}`,
    })),
  );
}

export async function stopArchivedComputer(
  deps: BotLifecycleDeps,
  computer: Computer,
  context: AdapterContext,
) {
  const reason = await checkpointAndStopComputer(deps, computer, toComputerRef(computer), context);
  const stopped = await deps.prisma.computer.updateMany({
    where: { id: computer.id, state: "running", providerRef: computer.providerRef },
    data: stoppedComputer({ machine: "kept", control: "keep" }),
  });
  if (stopped.count) {
    await recordComputerRunEnd(deps.prisma, computer, reason);
    await signalComputerStop(deps.events, computer);
  }
}
