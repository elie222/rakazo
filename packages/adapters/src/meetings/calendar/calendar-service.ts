import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  JobPublisher,
  MeetingCalendarEvent,
  MeetingCalendarProvider,
  MeetingJoinRequest,
} from "@rakazo/adapter-kit";
import { MeetingCalendarScheduleRejected, RetryJobLaterError } from "@rakazo/adapter-kit";
import type { Actor, MeetingCalendarUpcoming } from "@rakazo/contracts";
import type { MeetingCalendarAction } from "@rakazo/core";
import { ClientError, deadlineSignal } from "@rakazo/core";
import type { HeldLease, Prisma, PrismaClient } from "@rakazo/db";
import { assertLeaseHeld, LeaseHeldError, runAsSystem, withLease } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import {
  countSpaceMeetingsForDay,
  MEETING_DAILY_LIMIT,
  meetingUtcDayStart,
} from "../meeting-quota.js";
import type { MeetingService } from "../meeting-service.js";
import { MEETING_SESSION_DURATION } from "../meeting-service.js";
import type { MeetingCalendarAccountVault } from "./calendar-accounts.js";
import { CalendarAuthorization, signCalendarConnectionRef } from "./calendar-authorization.js";
import type { AdmissionCandidates, Booking } from "./calendar-bookings.js";
import {
  displaceAutomaticBooking,
  reconcileBookingOwner,
  reconcileStartedBooking,
  removeCalendarBooking,
  syncScheduledTranscriptSharing,
} from "./calendar-bookings.js";
import { scheduleBooking } from "./calendar-release.js";
import type { CalendarReservation } from "./calendar-rules.js";
import {
  activeCalendarRules,
  eligibleCalendarLink,
  isInternalMeeting,
  matchCalendarRule,
  meetingBookingKey,
  meetingOrganizationMembers,
  pendingRemovalDigest,
  privateSeriesEvents,
  pruneOccurrenceRules,
  recordSkippedEvent,
  refreshWithdrawals,
  saveAutoJoin,
  saveCalendarSelection,
  selectedCalendarRule,
} from "./calendar-rules.js";

const CONNECT_RECOVERY_MS = 10 * 60_000;
const CONNECT_RETRY_MS = 30_000;
const SYNC_MS = 60_000;
const CLEANUP_MARGIN_MS = 5_000;
const ADMISSION_RECHECK_MS = 2 * 60_000;
const CALENDAR_LOOKAHEAD_MS = 14 * 24 * 60 * 60_000;
const CALENDAR_REFRESH_MS = 6 * 60 * 60_000;

type Owner = Pick<Actor, "spaceId" | "userId">;
type Connection = Owner & {
  id: string;
  provider: string;
  externalCalendarId: string | null;
  disconnecting: boolean;
  createdAt: Date;
  eventsDigest: string | null;
};

export interface MeetingCalendarOptions {
  prisma: PrismaClient;
  jobs: JobPublisher;
  meetings?: Pick<MeetingService, "prepareLeave">;
  provider: MeetingCalendarProvider;
  webOrigin: string;
  enabled: (spaceId: string) => boolean;
  oauthStateKey: string;
  buildJoin: (input: MeetingJoinRequest) => MeetingJoinRequest | Promise<MeetingJoinRequest>;
  publish: (owner: Owner) => Promise<void>;
  /** Seals the account details of password sign-in calendars (CalDAV). */
  accounts?: MeetingCalendarAccountVault;
  now?: () => Date;
}

export class MeetingCalendarService {
  readonly authorization: CalendarAuthorization;

  constructor(private readonly options: MeetingCalendarOptions) {
    this.authorization = new CalendarAuthorization(
      options,
      {
        backup: (connectionId, workMs) => this.backup(connectionId, workMs),
        run: (job) => this.runNow(job),
      },
      () => this.now(),
    );
  }

  available(spaceId: string) {
    return this.options.enabled(spaceId);
  }

  async upcoming(actor: Owner, botId: string): Promise<MeetingCalendarUpcoming> {
    const { provider, prisma } = this.options;
    if (!this.available(actor.spaceId)) {
      return { available: false, connected: false, calendarLabel: "", events: [] };
    }
    const connection = await this.authorization.connection(actor);
    const calendar = {
      available: true,
      connected: Boolean(connection?.externalCalendarId && !connection.disconnecting),
      connecting: Boolean(
        connection && !connection.externalCalendarId && !connection.disconnecting,
      ),
      disconnecting: connection?.disconnecting ?? false,
      calendarLabel: provider.calendarLabel,
      signIn: provider.signIn ?? "oauth",
    };
    if (!connection?.externalCalendarId || connection.disconnecting)
      return { ...calendar, events: [] };

    const events: MeetingCalendarUpcoming["events"] = [];
    const [storedRules, bookings] = await Promise.all([
      prisma.meetingCalendarRule.findMany({ where: { connectionId: connection.id } }),
      prisma.meetingCalendarBooking.findMany({
        where: { connectionId: connection.id, linked: true },
      }),
    ]);
    const rules = await activeCalendarRules(prisma, actor, storedRules);
    const automatic = rules.find((rule) => rule.scope === "calendar")?.botId;
    const scheduled = new Set(bookings.map((booking) => booking.eventId));
    for await (const event of provider.listEvents(
      connection.externalCalendarId,
      this.upcomingWindow(),
      deadlineSignal(15_000),
    )) {
      const link = this.eligibleLink(event);
      if (!link) continue;
      const rule = matchCalendarRule(rules, event);
      const selection = !rule
        ? "none"
        : !rule.botId
          ? "skipped"
          : rule.botId !== botId
            ? "another_bot"
            : rule.scope === "series"
              ? "series"
              : "once";
      events.push({
        id: event.id,
        title: event.title,
        startsAt: event.startsAt.getTime(),
        endsAt: event.endsAt.getTime(),
        platform: link.platform,
        recurring: event.seriesId !== null,
        selection,
        ...(rule?.scope === "calendar" && rule.botId === botId && { automatic: true }),
        scheduled: scheduled.has(event.id),
      });
    }
    events.sort((first, second) => first.startsAt - second.startsAt);
    const waiting = (event: (typeof events)[number]) =>
      !event.scheduled && (event.selection === "once" || event.selection === "series");
    const days = new Set(
      events.filter(waiting).map(({ startsAt }) => meetingUtcDayStart(startsAt)),
    );
    const fullDays = new Set<number>();
    if (days.size) {
      await runAsSystem("read meeting quota for selected calendar events", async () => {
        await Promise.all(
          [...days].map(async (day) => {
            if (
              (await countSpaceMeetingsForDay(prisma, actor.spaceId, new Date(day))) >=
              MEETING_DAILY_LIMIT
            ) {
              fullDays.add(day);
            }
          }),
        );
      });
    }
    return {
      ...calendar,
      autoJoin: !automatic ? "off" : automatic === botId ? "this_bot" : "another_bot",
      events: events.map((event) => ({
        ...event,
        quotaReached: waiting(event) && fullDays.has(meetingUtcDayStart(event.startsAt)),
      })),
    };
  }

  async setAutoJoin(actor: Owner, botId: string, enabled: boolean) {
    this.requireEnabled(actor.spaceId);
    const connection = await this.authorization.connection(actor);
    if (!connection?.externalCalendarId || connection.disconnecting)
      throw new ClientError("CONFLICT", "Connect a calendar first.");
    const backup = this.backup(connection.id);
    await this.options.prisma.$transaction(async (tx) => {
      if (!(await this.lockConnectedCalendar(tx, connection.id)))
        throw new ClientError("CONFLICT", "This calendar is disconnecting.");
      await saveAutoJoin(tx, actor, connection.id, botId, enabled);
      await refreshWithdrawals(tx, actor, connection.id, this.now());
      await this.options.jobs.enqueueIn(tx, backup);
    });
    await bestEffort("reconcile meeting calendar", this.runNow(backup));
  }

  async updateSelection(
    actor: Owner,
    botId: string,
    eventId: string,
    action: MeetingCalendarAction,
    shareTranscript = false,
  ) {
    this.requireEnabled(actor.spaceId);
    const { prisma, provider } = this.options;
    const connection = await this.authorization.connection(actor);
    if (!connection?.externalCalendarId || connection.disconnecting) {
      throw new ClientError("CONFLICT", "Connect a calendar first.");
    }
    const owner = provider.eventCalendarId?.(eventId);
    if (owner !== undefined && owner !== connection.externalCalendarId) {
      throw new ClientError("NOT_FOUND", "This calendar meeting is no longer available.");
    }
    const event = await provider.getEvent(eventId, deadlineSignal(10_000));
    if (!event || event.calendarId !== connection.externalCalendarId || !this.eligibleLink(event)) {
      throw new ClientError("NOT_FOUND", "This calendar meeting is no longer available.");
    }
    const { startsThrough } = this.upcomingWindow();
    const occurrences =
      action === "series" && event.seriesId && !shareTranscript
        ? await privateSeriesEvents(prisma, provider, connection, botId, event, startsThrough)
        : [event];
    const backup = this.backup(connection.id);
    await prisma.$transaction(async (tx) => {
      // Serialize choices with disconnect and scheduling.
      if (!(await this.lockConnectedCalendar(tx, connection.id)))
        throw new ClientError("CONFLICT", "This calendar is disconnecting.");
      await saveCalendarSelection(
        tx,
        actor,
        connection.id,
        botId,
        event,
        action,
        shareTranscript,
        occurrences,
      );
      await refreshWithdrawals(
        tx,
        actor,
        connection.id,
        this.now(),
        action === "series" || action === "removeSeries" ? undefined : eventId,
      );
      await this.options.jobs.enqueueIn(tx, backup);
    });
    await bestEffort("reconcile meeting calendar", this.runNow(backup));
  }

  async disconnect(actor: Owner) {
    const connection = await this.authorization.connection(actor);
    if (!connection) return;
    const backup = this.backup(connection.id);
    await this.options.prisma.$transaction(async (tx) => {
      await tx.meetingCalendarConnection.updateMany({
        where: { id: connection.id },
        data: { disconnecting: true },
      });
      await this.options.jobs.enqueueIn(tx, backup);
    });
    await bestEffort("reconcile meeting calendar", this.runNow(backup));
  }

  disconnectUser(userId: string) {
    return this.disconnectScope({ userId });
  }

  disconnectOwner({ spaceId, userId }: Owner) {
    return this.disconnectScope({ spaceId, userId });
  }

  disconnectSpace(spaceId: string) {
    return this.disconnectScope({ spaceId });
  }

  private async disconnectScope(scope: { spaceId: string; userId?: string } | { userId: string }) {
    const { prisma, jobs, provider } = this.options;
    const backups = await runAsSystem(
      "remove calendar access when its owner or Space loses access",
      () =>
        prisma.$transaction(async (tx) => {
          const rows = await tx.meetingCalendarConnection.updateManyAndReturn({
            where: { ...scope, provider: provider.id },
            data: { disconnecting: true },
            select: { id: true },
          });
          const pending = rows.map(({ id }) => ({
            ...this.backup(id),
            // This key also identifies the backup written by the member-departure trigger.
            replaceKey: `meeting-calendar:disconnect:${id}`,
          }));
          if (pending.length) await jobs.enqueueManyIn(tx, pending);
          return pending;
        }),
    );
    // Keep provider handles available until sync confirms the disconnect.
    const outcomes = await Promise.allSettled(backups.map((backup) => this.runNow(backup)));
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
  }

  verifyChange(body: string, headers: Headers) {
    return this.options.provider.verifyChange(body, headers);
  }

  async providerChanged(calendarId: string) {
    await runAsSystem("route signed calendar update to its owner", async () => {
      const { provider, prisma } = this.options;
      let connection = await prisma.meetingCalendarConnection.findFirst({
        where: { provider: provider.id, externalCalendarId: calendarId },
      });
      if (!connection) {
        const signal = deadlineSignal(8_000);
        const remote = await provider.getConnection(calendarId, signal);
        const id = this.matchConnectionRef(remote?.connectionRef);
        if (!remote || !id) return;
        connection = await prisma.meetingCalendarConnection.findFirst({
          where: { id, provider: provider.id, externalCalendarId: null },
        });
        if (!connection) {
          // An authenticated callback can report a resource accepted after its
          // local recovery window. The signed reference proves it is ours.
          const alreadyBound = await prisma.meetingCalendarConnection.findFirst({
            where: { id, provider: provider.id, externalCalendarId: calendarId },
          });
          if (!alreadyBound) await provider.disconnect(calendarId, signal);
          return;
        }
      }
      const backup = this.backup(connection.id);
      await this.options.jobs.enqueue(backup);
      void bestEffort(
        "reconcile meeting calendar",
        this.runNow(backup, { coalesceWhenBusy: true }),
      );
    });
  }

  async sync(connectionId: string) {
    const { prisma, provider } = this.options;
    await runAsSystem("reconcile scheduled meetings for an owned calendar", () =>
      withLease(
        prisma,
        `meeting-calendar:${connectionId}`,
        { ttlMs: 30_000, signal: deadlineSignal(SYNC_MS) },
        async (lease) => {
          const connection = await prisma.meetingCalendarConnection.findFirst({
            where: { id: connectionId, provider: provider.id },
            include: { rules: true, bookings: true },
          });
          if (!connection) return;
          if (!connection.disconnecting) await this.scheduleCalendarRefresh(connectionId);
          const recovered = connection.externalCalendarId
            ? null
            : await this.recoverConnection(connection, lease);
          const calendarId = connection.externalCalendarId ?? recovered?.calendarId;
          if (!calendarId) return;

          const member = await prisma.spaceMember.findFirst({
            where: {
              spaceId: connection.spaceId,
              userId: connection.userId,
              member: { user: { deactivatedAt: null } },
              space: { deletionClaimId: null },
            },
          });
          const enabled = this.options.enabled(connection.spaceId);
          // An imported calendar can arrive before the destination permits its Space.
          if (!enabled && member && !connection.disconnecting && provider.schedulesPerSession) {
            for (const booking of connection.bookings)
              await removeCalendarBooking(this.options, connectionId, booking, lease);
            return;
          }
          const status =
            connection.disconnecting || !member || !enabled
              ? "disconnected"
              : (recovered?.status ??
                (await provider.getConnection(calendarId, lease.signal))?.status);
          if (
            status === "connecting" &&
            this.now().getTime() - connection.createdAt.getTime() < CONNECT_RECOVERY_MS
          ) {
            throw new RetryJobLaterError(CONNECT_RETRY_MS);
          }
          if (status !== "connected") {
            if (provider.schedulesPerSession) {
              // These participants are not tied to the calendar, so removing it keeps them.
              for (const booking of connection.bookings)
                await removeCalendarBooking(this.options, connectionId, booking, lease);
            }
            await provider.disconnect(calendarId, deadlineSignal(12_000, lease.signal));
            await prisma.$transaction(async (tx) => {
              await assertLeaseHeld(tx, lease);
              await tx.meetingCalendarConnection.deleteMany({ where: { id: connectionId } });
              for (const booking of connection.bookings)
                await reconcileBookingOwner(tx, booking.sessionId, this.now());
            });
            await this.options.publish(connection);
            return;
          }

          const window = this.upcomingWindow();
          const events = [];
          const retries = new Map<string, unknown>();
          const remove = async (booking: Booking) => {
            const failure = await removeCalendarBooking(this.options, connectionId, booking, lease);
            if (failure) retries.set(booking.eventId, failure.error);
            return !failure;
          };
          const incomplete: ((eventId: string) => boolean)[] = [];
          for await (const event of provider.listEvents(
            calendarId,
            {
              ...window,
              onIncomplete: (affected) => incomplete.push(affected),
            },
            lease.signal,
          ))
            events.push(event);

          const rules = await activeCalendarRules(prisma, connection, connection.rules);
          const members =
            rules.length || connection.bookings.length
              ? await meetingOrganizationMembers(prisma, connection.spaceId)
              : new Set<string>();
          const automatic = (event: MeetingCalendarEvent) =>
            matchCalendarRule(rules, event)?.scope === "calendar";
          events.sort((a, b) => Number(automatic(a)) - Number(automatic(b)));
          const bookings = new Map(
            connection.bookings.map((booking) => [booking.eventId, booking]),
          );
          for (const booking of bookings.values()) {
            if (booking.configDigest !== pendingRemovalDigest) continue;
            await remove(booking);
            bookings.delete(booking.eventId);
          }
          for (const event of events) {
            if (retries.has(event.id)) continue;
            if (event.startsAt <= this.now() && bookings.has(event.id)) continue;
            const previous = bookings.get(event.id);
            bookings.delete(event.id);
            const rule =
              previous || matchCalendarRule(rules, event)?.botId
                ? await selectedCalendarRule(prisma, connection, event)
                : null;
            const link = this.eligibleLink(event, window);
            const bot = rule?.botId
              ? await prisma.bot.findFirst({
                  where: { id: rule.botId, spaceId: connection.spaceId, archivedAt: null },
                  select: { id: true, name: true },
                })
              : null;
            if (rule && bot && link && event.meetingUrl) {
              lease.signal.throwIfAborted();
              // A valid reservation that started during this pass can already be joining.
              if (event.startsAt <= this.now()) continue;
              const key = meetingBookingKey(connection.spaceId, bot.id, link.key, event.startsAt);
              const expiresAt = new Date(event.startsAt.getTime() + MEETING_SESSION_DURATION);
              const internalMeeting = isInternalMeeting(event.participantEmails, members);
              const configDigest = createHmac("sha256", this.options.oauthStateKey)
                .update(JSON.stringify([link.url, bot.name, event.startsAt.toISOString()]))
                .digest("base64url");
              const reservation = { internalMeeting, configDigest, expiresAt, key };
              if (previous) {
                const prior = await prisma.meetingSession.findFirst({
                  where: { id: previous.sessionId },
                  select: { botId: true, activeKey: true, closedAt: true, status: true },
                });
                // Only cancellation of this bot's own session overrides its selection.
                if (prior?.botId === bot.id && (prior.closedAt || prior.status === "leaving")) {
                  await this.skipIfSelected(
                    connection,
                    event,
                    bot.id,
                    lease,
                    prior.status === "failed" ? rule : undefined,
                  );
                  await remove(previous);
                  continue;
                }
                if (
                  prior?.activeKey === key &&
                  previous.linked &&
                  previous.configDigest === configDigest
                ) {
                  if (
                    previous.internalMeeting !== internalMeeting ||
                    previous.shareTranscript !== rule.shareTranscript ||
                    previous.seriesId !== event.seriesId ||
                    previous.withdrawn
                  )
                    await this.reserve(
                      connection,
                      event,
                      bot.id,
                      link.platform,
                      { ...reservation, linkedSessionId: previous.sessionId },
                      lease,
                    );
                  continue;
                }
                if (prior?.activeKey !== key && !(await remove(previous))) continue;
              }

              const admitted = await this.reserve(
                connection,
                event,
                bot.id,
                link.platform,
                reservation,
                lease,
                { events, bookings, rules },
              );
              if (admitted === "leaving") {
                retries.set(event.id, new RetryJobLaterError(CONNECT_RETRY_MS));
                continue;
              }
              if (!admitted) continue;
              const { id: sessionId, displaced } = admitted;
              if (displaced) {
                await remove(displaced);
                bookings.delete(displaced.eventId);
              }

              const booking = { eventId: event.id, sessionId, startsAt: event.startsAt };
              const request = await this.options.buildJoin({
                sessionId,
                meetingUrl: link.url,
                platform: link.platform,
                botName: `${bot.name.slice(0, 88)} · Rakazo`,
                expiresAt,
              });
              const requested = await selectedCalendarRule(prisma, connection, event);
              if (requested?.botId !== bot.id) {
                await remove(booking);
                continue;
              }
              let externalId: string;
              try {
                externalId = await scheduleBooking(prisma, provider, event, key, request, lease);
              } catch (error) {
                if (!(error instanceof MeetingCalendarScheduleRejected)) throw error;
                // An edit can be refused once the participant is joining. Keep its reservation.
                if (error.existingReservation) {
                  // A refused edit leaves the previous booking eligible to own the shared session.
                  if (previous?.linked && previous.sessionId === sessionId) {
                    await prisma.$transaction(async (tx) => {
                      await assertLeaseHeld(tx, lease);
                      await tx.meetingCalendarBooking.updateMany({
                        where: { connectionId, eventId: event.id, sessionId, configDigest },
                        data: { linked: true, configDigest: previous.configDigest },
                      });
                      await reconcileBookingOwner(tx, sessionId, this.now());
                    });
                  }
                  retries.set(event.id, error);
                  continue;
                }
                await this.skipIfSelected(connection, event, bot.id, lease, requested);
                await remove(booking);
                continue;
              }
              const cancelled = await prisma.$transaction(async (tx) => {
                await assertLeaseHeld(tx, lease);
                const connected = await this.lockConnectedCalendar(tx, connectionId);
                await tx.$queryRaw`SELECT id FROM meeting_sessions WHERE id = ${sessionId} FOR UPDATE`;
                const session = await tx.meetingSession.findFirst({
                  where: { id: sessionId },
                  select: { externalId: true, closedAt: true, status: true },
                });
                if (
                  session &&
                  (!session.externalId ||
                    (provider.schedulesPerSession &&
                      session.externalId !== externalId &&
                      session.status === "scheduled"))
                ) {
                  await tx.meetingSession.update({
                    where: { id: sessionId },
                    data: { externalId },
                  });
                }
                const latest = connected ? await selectedCalendarRule(tx, connection, event) : null;
                const selected = latest?.botId === bot.id;
                if (!session || session.closedAt || session.status === "leaving" || !selected) {
                  // Keep the provider ID for cleanup and wake any other bookers.
                  const others = await tx.meetingCalendarBooking.findMany({
                    where: { sessionId, connectionId: { not: connectionId } },
                    distinct: ["connectionId"],
                    select: { connectionId: true },
                  });
                  await this.options.jobs.enqueueManyIn(
                    tx,
                    others.map(({ connectionId }) => ({
                      ...this.backup(connectionId),
                      availableAt: this.now(),
                    })),
                  );
                  if (session?.status === "leaving" && !session.closedAt) {
                    await this.options.jobs.enqueueIn(tx, {
                      name: "meeting.work",
                      payload: { sessionId, action: "leave" },
                      availableAt: this.now(),
                      replaceKey: `meeting:${sessionId}:leave`,
                      queueName: `meeting:${sessionId}`,
                    });
                  }
                  if (!selected) return "selection-changed";
                  return session?.status === "failed" ? "failed" : "closed";
                }
                await tx.meetingCalendarBooking.update({
                  where: { connectionId_eventId: { connectionId, eventId: event.id } },
                  data: { linked: true, shareTranscript: latest.shareTranscript },
                });
                await reconcileBookingOwner(tx, sessionId, this.now());
                const availableAt = new Date(event.startsAt.getTime() - ADMISSION_RECHECK_MS);
                if (availableAt > this.now()) {
                  await this.options.jobs.enqueueIn(tx, {
                    name: "meeting.calendar-sync",
                    payload: { connectionId },
                    availableAt,
                    replaceKey: `meeting-calendar:recheck:${connectionId}:${event.id}`,
                    queueName: `meeting-calendar:${connectionId}`,
                  });
                }
                return null;
              });
              if (cancelled === "closed" || cancelled === "failed")
                await this.skipIfSelected(
                  connection,
                  event,
                  bot.id,
                  lease,
                  cancelled === "failed" ? requested : undefined,
                );
              if (cancelled) await remove(booking);
            } else if (previous) {
              await remove(previous);
            }
          }
          const past: string[] = [];
          for (const booking of bookings.values()) {
            if (booking.startsAt > this.now()) {
              if (!incomplete.some((affected) => affected(booking.eventId))) await remove(booking);
            } else {
              const cancel = await reconcileStartedBooking(
                prisma,
                provider,
                connection,
                calendarId,
                booking,
                members,
                lease,
              ).catch((error: unknown) => {
                lease.signal.throwIfAborted();
                retries.set(booking.eventId, error);
              });
              if (cancel) await remove(booking);
              else if (cancel === false) past.push(booking.sessionId);
            }
          }
          if (past.length) {
            await prisma.$transaction(async (tx) => {
              await assertLeaseHeld(tx, lease);
              const unfinished = await tx.meetingSession.findMany({
                where: { id: { in: past }, OR: [{ closedAt: null }, { status: "processing" }] },
                select: { id: true },
              });
              await tx.meetingCalendarBooking.deleteMany({
                where: {
                  connectionId,
                  sessionId: { in: past, notIn: unfinished.map(({ id }) => id) },
                },
              });
            });
          }
          await this.publishChanges(connection, events, lease);
          await pruneOccurrenceRules(
            this.options,
            this.now(),
            connectionId,
            calendarId,
            connection.rules,
            lease,
          );
          if (retries.size) throw retries.values().next().value;
        },
      ),
    );
  }

  private async scheduleCalendarRefresh(connectionId: string) {
    // Sparse backup for missed webhooks, with a stable per-calendar phase so
    // all connections on a deployment do not refresh together.
    const interval = this.options.provider.refreshIntervalMs ?? CALENDAR_REFRESH_MS;
    const phase = createHash("sha256").update(connectionId).digest().readUInt32BE() % interval;
    const after = this.now().getTime() + 60_000;
    const time = Math.ceil((after - phase) / interval) * interval + phase;
    await this.options.jobs.enqueue({
      ...this.backup(connectionId),
      availableAt: new Date(time),
      replaceKey: `meeting-calendar:refresh:${connectionId}:${time}`,
      keepExisting: true,
    });
  }

  private async recoverConnection(connection: Connection, lease: HeldLease) {
    const { provider, prisma } = this.options;
    const remote = await provider.findConnection(
      signCalendarConnectionRef(this.options.oauthStateKey, connection.id),
      new Date(connection.createdAt.getTime() - CONNECT_RETRY_MS),
      lease.signal,
    );
    if (remote) {
      await prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        await tx.meetingCalendarConnection.update({
          where: { id: connection.id },
          data: { externalCalendarId: remote.calendarId },
        });
      });
      return remote;
    }
    if (this.now().getTime() - connection.createdAt.getTime() < CONNECT_RECOVERY_MS) {
      throw new RetryJobLaterError(CONNECT_RETRY_MS);
    }

    // A definite negative lookup after the recovery window lets the user start
    // a new authorization. A late provider webhook still cleans up this attempt.
    await prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      await tx.meetingCalendarConnection.deleteMany({
        where: { id: connection.id, externalCalendarId: null },
      });
    });
    await this.options.publish(connection);
    return null;
  }

  private async publishChanges(
    connection: Connection,
    events: readonly MeetingCalendarEvent[],
    lease: HeldLease,
  ) {
    const { prisma } = this.options;
    const [rules, bookings] = await Promise.all([
      prisma.meetingCalendarRule.findMany({
        where: { connectionId: connection.id },
        orderBy: [{ scope: "asc" }, { targetId: "asc" }],
        select: { scope: true, targetId: true, botId: true },
      }),
      prisma.meetingCalendarBooking.findMany({
        where: { connectionId: connection.id, linked: true },
        orderBy: { eventId: "asc" },
        select: { eventId: true },
      }),
    ]);
    const visible = events
      .filter((event) => this.eligibleLink(event))
      .sort((first, second) => first.id.localeCompare(second.id));
    const digest = createHmac("sha256", this.options.oauthStateKey)
      .update(JSON.stringify([visible, rules, bookings]))
      .digest("base64url");
    if (connection.eventsDigest === digest) return;

    // Save the digest after publishing so the durable retry will send the signal
    // again if publishing fails following a committed calendar update.
    await this.options.publish(connection);
    await prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      await tx.meetingCalendarConnection.updateMany({
        where: { id: connection.id },
        data: { eventsDigest: digest },
      });
    });
  }

  private async reserve(
    connection: Connection,
    event: MeetingCalendarEvent,
    botId: string,
    platform: MeetingJoinRequest["platform"],
    { internalMeeting, configDigest, expiresAt, key, linkedSessionId }: CalendarReservation,
    lease: HeldLease,
    candidates?: AdmissionCandidates,
  ) {
    const { prisma, provider } = this.options;
    const { id: eventId, startsAt } = event;
    return withLease(
      prisma,
      `meeting-admission:${connection.spaceId}`,
      { ttlMs: 15_000, signal: lease.signal },
      (admission) =>
        prisma.$transaction(async (tx) => {
          await assertLeaseHeld(tx, lease);
          await assertLeaseHeld(tx, admission);
          if (!(await this.lockConnectedCalendar(tx, connection.id))) return null;
          const rule = await selectedCalendarRule(tx, connection, event);
          if (rule?.botId !== botId) return null;
          const { shareTranscript } = rule;
          // Reserve the link with the session. Last-unlink cleanup locks the same
          // session row and keeps it while another calendar is being attached.
          const [existing] = await tx.$queryRaw<{ id: string; status: string }[]>`
            SELECT id, status FROM meeting_sessions WHERE "activeKey" = ${key} FOR UPDATE
          `;
          if (linkedSessionId && existing?.id !== linkedSessionId) return null;
          if (existing?.status === "leaving") return "leaving" as const;
          let displaced: Booking | undefined;
          if (
            !existing &&
            (await countSpaceMeetingsForDay(tx, connection.spaceId, startsAt)) >=
              MEETING_DAILY_LIMIT
          ) {
            if (!candidates || rule.scope === "calendar" || startsAt <= this.now()) return null;
            displaced = await displaceAutomaticBooking(
              tx,
              connection,
              event,
              candidates,
              this.now(),
            );
            if (!displaced) return null;
          }
          const id = existing?.id ?? randomUUID();
          if (!existing) {
            await tx.meetingSession.create({
              data: {
                id,
                spaceId: connection.spaceId,
                userId: connection.userId,
                botId,
                provider: provider.participantProvider ?? provider.id,
                platform,
                status: "scheduled",
                shareTranscript,
                activeKey: key,
                expiresAt,
                scheduledFor: startsAt,
                // If a scheduling response is lost, expiry may reconcile by metadata.
                requestedAt: provider.schedulesPerSession ? null : this.now(),
              },
            });
            await this.options.jobs.enqueueIn(tx, {
              name: "meeting.work",
              payload: { sessionId: id, action: "expire" },
              availableAt: expiresAt,
              replaceKey: `meeting:${id}:expire`,
              queueName: `meeting:${id}`,
            });
          }
          const booking = {
            internalMeeting,
            sessionId: id,
            seriesId: event.seriesId,
            withdrawn: false,
            startsAt,
            configDigest,
            shareTranscript,
          };
          const where = { connectionId: connection.id, eventId };
          await tx.meetingCalendarBooking.upsert({
            where: { connectionId_eventId: where },
            create: { ...where, ...booking },
            update: { ...booking, linked: Boolean(linkedSessionId) },
          });
          if (existing) await syncScheduledTranscriptSharing(tx, id);
          return { id, displaced };
        }),
    );
  }

  private async lockConnectedCalendar(tx: Prisma.TransactionClient, connectionId: string) {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM meeting_calendar_connections
      WHERE id = ${connectionId} AND NOT disconnecting
      FOR UPDATE
    `;
    return Boolean(row);
  }

  private async skipIfSelected(
    connection: Connection,
    event: MeetingCalendarEvent,
    botId: string,
    lease: HeldLease,
    rejected?: { scope: string; targetId: string; shareTranscript: boolean },
  ) {
    const connectionId = connection.id;
    await this.options.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      if (!(await this.lockConnectedCalendar(tx, connectionId))) return;
      const rule = await selectedCalendarRule(tx, connection, event);
      if (rule?.botId !== botId) return;
      if (
        rejected &&
        (rejected.scope !== rule.scope ||
          rejected.targetId !== rule.targetId ||
          rejected.shareTranscript !== rule.shareTranscript)
      )
        return;
      await recordSkippedEvent(
        tx,
        connectionId,
        event.id,
        event.startsAt,
        rejected?.scope === "calendar" ? botId : null,
      );
    });
  }

  private upcomingWindow() {
    const upcoming = this.now();
    return { upcoming, startsThrough: new Date(upcoming.getTime() + CALENDAR_LOOKAHEAD_MS) };
  }

  private eligibleLink(event: MeetingCalendarEvent, window = this.upcomingWindow()) {
    return eligibleCalendarLink(event, window);
  }

  private requireEnabled(spaceId: string) {
    if (!this.options.enabled(spaceId)) {
      throw new ClientError("FORBIDDEN", "Calendar scheduling is unavailable in this Space.");
    }
  }

  private matchConnectionRef(ref?: string) {
    const id = ref?.split(".", 1)[0];
    if (!id || !ref || !/^[0-9a-f-]{36}$/u.test(id)) return null;
    const expected = Buffer.from(signCalendarConnectionRef(this.options.oauthStateKey, id));
    const received = Buffer.from(ref);
    return expected.length === received.length && timingSafeEqual(expected, received) ? id : null;
  }

  private backup(connectionId: string, workMs = SYNC_MS) {
    return {
      name: "meeting.calendar-sync" as const,
      payload: { connectionId },
      queueName: `meeting-calendar:${connectionId}`,
      replaceKey: `meeting-calendar:${randomUUID()}`,
      availableAt: new Date(this.now().getTime() + workMs + CLEANUP_MARGIN_MS),
    };
  }

  async prepareCalendarCleanup(tx: Prisma.TransactionClient, ids: string[]) {
    const backups = ids.map((id) => this.backup(id));
    await this.options.jobs.enqueueManyIn(tx, backups);
    return () =>
      Promise.all(backups.map((job) => bestEffort("reconcile meeting calendar", this.runNow(job))));
  }

  private async runNow(
    backup: ReturnType<MeetingCalendarService["backup"]>,
    { coalesceWhenBusy = false } = {},
  ) {
    try {
      await this.sync(backup.payload.connectionId);
    } catch (error) {
      if (coalesceWhenBusy && error instanceof LeaseHeldError) {
        // Keep the request's own backup until the shared catch-up is durable.
        // The running sync must only cancel its own backup.
        const { connectionId } = backup.payload;
        await this.options.jobs.enqueue({
          ...backup,
          replaceKey: `meeting-calendar:webhook-recheck:${connectionId}`,
          availableAt: new Date(this.now().getTime() + CONNECT_RETRY_MS),
        });
        await this.options.jobs.cancel(backup.replaceKey);
        return;
      }
      const delay =
        error instanceof RetryJobLaterError
          ? error.delayMs
          : error instanceof LeaseHeldError
            ? CONNECT_RETRY_MS
            : 0;
      await this.options.jobs.enqueue({
        ...backup,
        availableAt: new Date(this.now().getTime() + delay),
      });
      throw error;
    }
    await this.options.jobs.cancel(backup.replaceKey);
  }

  private now() {
    return this.options.now?.() ?? new Date();
  }
}
