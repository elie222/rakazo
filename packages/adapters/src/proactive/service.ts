import { randomUUID } from "node:crypto";
import type { BackgroundJobPayloads, JobPublisher } from "@rakazo/adapter-kit";
import type { MeetingCalendarAccount, ProactiveOverview, SourceAction } from "@rakazo/contracts";
import {
  ROUTINE_WATCH_DEFAULT_MINUTES,
  ROUTINE_WATCH_MIN_MINUTES,
  WatchInterval,
} from "@rakazo/contracts";
import { ClientError, nextSourceCheck } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { accountDeactivated, assertLeaseHeld, LeaseHeldError, withLease } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { ExpoPushProvider } from "../notifications/expo-push.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import type { Accounts } from "./accounts.js";
import { notifyOwner, pendingAlerts } from "./alerts.js";
import { collectMail, reserveReview } from "./inbox.js";
import { enqueueMaintenance, jobKey, maintenanceKey, scheduleMaintenance } from "./maintenance.js";
import type { Binding, Owner, Snapshot, SourceRow } from "./state.js";
import {
  conflicts,
  fingerprint,
  proactiveScope,
  SourceSecrets,
  SourceUnavailable,
  visible,
} from "./state.js";

type Tx = Prisma.TransactionClient;
type Target = { botId: string };
type Exact = Target & { sourceId: string };
type Account = string | MeetingCalendarAccount;
type Check = BackgroundJobPayloads["proactive.check"];
const timeout = 60000;
const backupAt = () => new Date(Date.now() + timeout + 15000);
function sourceKey({ spaceId, userId }: Owner, identity: string) {
  return fingerprint([spaceId, userId, identity]);
}
function sourceAccount(binding: Binding): Account | undefined {
  if ("managed" in binding) return binding.managed.connectionId;
  if (binding.kind === "calendar") return binding.account;
}

function matchesAccount(binding: Binding, account: Account) {
  const saved = sourceAccount(binding);
  if (!saved || typeof saved === "string" || typeof account === "string") return saved === account;
  return (
    saved.username === account.username &&
    URL.parse(saved.serverUrl)?.href === URL.parse(account.serverUrl)?.href
  );
}

function respectCooldown({ notBefore }: Pick<SourceRow, "notBefore">) {
  if (notBefore && notBefore.getTime() > Date.now())
    throw Object.assign(new Error("Source deferred"), { until: notBefore });
}

function retryAfter(error: unknown) {
  return error instanceof Error && "until" in error && error.until instanceof Date
    ? error.until
    : undefined;
}

// A continuation consumes already discovered work without starting another polling cycle.
function nextCheck(
  last: Date,
  interval: number | null,
  notBefore: Date | null,
  state: Snapshot | null,
) {
  const regular = interval ? nextSourceCheck(last, interval, notBefore) : null;
  if (!state?.pending?.length && !state?.unconfirmed?.length && !state?.more)
    return regular ?? notBefore;
  const resume = new Date(Math.max(state.reviewAfter ?? Date.now(), notBefore?.getTime() ?? 0));
  return regular && regular < resume ? regular : resume;
}

export { proactiveScope };

async function authorize(db: Tx, { spaceId, userId }: Owner, botId: string) {
  const bot = await db.bot.findFirst({
    where: {
      id: botId,
      spaceId,
      userId,
      archivedAt: null,
      space: { deletingAt: null, memberships: { some: { userId } } },
    },
    select: { space: { select: { pausedAt: true } } },
  });
  if (bot?.space.pausedAt) throw new ClientError("CONFLICT", "This space is paused.");
  if (!bot || (await accountDeactivated(db, userId))) throw new SourceUnavailable();
}
async function lockSources(tx: Tx, { spaceId, userId }: Owner) {
  // Serialize source changes without blocking the first usage insert's foreign key check.
  await tx.$queryRaw`SELECT id FROM space_members WHERE "spaceId"=${spaceId} AND "userId"=${userId} FOR NO KEY UPDATE`;
  await tx.$queryRaw`SELECT id FROM proactive_sources WHERE "spaceId"=${spaceId} AND "userId"=${userId} ORDER BY id FOR UPDATE`;
}
async function lock(db: Tx, id: string) {
  await db.$queryRaw`SELECT id FROM proactive_sources WHERE id = ${id} FOR UPDATE`;
  return db.proactiveSource.findUnique({ where: { id } });
}
const calendarReader = () => import("../providers/meeting/caldav/private-calendar.js");

export class ProactiveService {
  private readonly secrets: SourceSecrets;
  constructor(
    private readonly db: PrismaClient,
    private readonly jobs: JobPublisher,
    private readonly events: ThreadEvents,
    encryptionKey: string,
    private readonly accounts: Accounts,
    private readonly push?: Pick<ExpoPushProvider, "privateSuggestions">,
    private readonly reader = calendarReader,
  ) {
    this.secrets = new SourceSecrets(new EncryptedSecretStore(encryptionKey));
  }
  private async changed({ spaceId, userId }: Owner) {
    await bestEffort(
      "signal private suggestions",
      this.events.publishSpaceChange?.(proactiveScope(spaceId, userId), "proactive"),
    );
  }
  async list({ spaceId, userId }: Owner, { botId }: Target): Promise<ProactiveOverview> {
    await authorize(this.db, { spaceId, userId }, botId);
    const rows = await this.db.proactiveSource.findMany({ where: { spaceId, userId } });
    const result: ProactiveOverview = {
      sources: [],
      items: [],
      alertsAvailable: !!this.push,
      replaceRequired: false,
    };
    for (const row of rows) {
      if (row.botId !== botId) {
        result.replaceRequired = true;
        continue;
      }
      const { id, paused, everyMinutes, failed } = row;
      const binding = await this.secrets.binding(row);
      const allowed =
        (await this.accounts.valid(this.db, row, binding)) && (await this.consent(row, binding));
      const snapshot = await this.secrets.snapshot(row);
      result.sources.push({
        id,
        name: binding.name,
        paused,
        failed: failed || !allowed,
        revoked: failed && !row.sealedState,
        everyMinutes,
        hours: snapshot?.hours ?? null,
      });
      if (paused || failed || !allowed) continue;
      for (const item of snapshot?.items ?? []) {
        if (binding.kind === "bot" && item.thread) {
          const current = await this.accounts.botRequest(row, item.thread);
          if (!current || fingerprint(current.id) !== item.key) continue;
        }
        if (visible(item, Date.now()))
          result.items.push({
            id: item.id,
            title: item.title,
            expiresAt: item.expiresAt,
            sourceId: id,
            overlapEnd: item.overlapEnd,
          });
      }
    }
    result.items.sort((a, b) => a.expiresAt - b.expiresAt);
    return result;
  }
  private async consent(row: SourceRow, binding: Binding, strict = false) {
    if (!("consent" in binding)) return true;
    try {
      return (await this.accounts.review.recipient(row)).consent.key === binding.consent;
    } catch (error) {
      if (strict) throw error;
      return false;
    }
  }
  // Check the whole owner's scope, including a previous bot while switching.
  private async discoverySources(
    db: Tx,
    { spaceId, userId, botId }: Owner & Target,
    account?: Account,
  ) {
    await authorize(db, { spaceId, userId }, botId);
    const rows = await db.proactiveSource.findMany({
      where: { spaceId, userId },
      select: {
        id: true,
        spaceId: true,
        userId: true,
        botId: true,
        sourceKey: true,
        paused: true,
        notBefore: true,
        nextCheckAt: true,
        generation: true,
        sealedSource: true,
      },
    });
    if (!account) return rows;
    for (const row of rows) {
      const waiting = row.notBefore && row.notBefore.getTime() > Date.now();
      if (!waiting && typeof account !== "string") continue;
      const binding = await this.secrets.binding(row);
      if (!matchesAccount(binding, account)) continue;
      // An inbox is the whole connection. A calendar account can offer other collections.
      if (waiting || (binding.kind === "inbox" && (row.botId === botId || row.paused)))
        throw new SourceUnavailable();
    }
    return rows;
  }
  // The provider limits an account, even if a different collection triggered the response.
  private async deferAccount(
    tx: Tx,
    scope: (Owner & Target) | SourceRow,
    account: Account,
    until: Date,
    checking?: string,
  ) {
    await lockSources(tx, scope);
    const rows = await this.discoverySources(tx, scope).catch((error) => {
      if (error instanceof ClientError) return [];
      throw error;
    });
    if (
      "generation" in scope &&
      !rows.some((r) => r.id === scope.id && r.generation === scope.generation && !r.paused)
    )
      return;
    for (const row of rows) {
      // A periodic check saves its own deadline together with its result.
      if (
        row.id === checking ||
        (!row.paused && !row.nextCheckAt) ||
        (row.notBefore && row.notBefore >= until)
      )
        continue;
      if (!matchesAccount(await this.secrets.binding(row), account)) continue;
      if (until.getTime() <= Date.now()) return;
      const updated = await tx.proactiveSource.update({
        where: { id: row.id },
        data: {
          notBefore: until,
          nextCheckAt: row.nextCheckAt && row.nextCheckAt < until ? until : row.nextCheckAt,
          revision: { increment: 1 },
        },
      });
      // No immediate attempt follows this transaction if the wait expires during the update.
      await this.schedule(tx, updated, true);
    }
  }
  private async recordDelay(
    scope: (Owner & Target) | SourceRow,
    account: Account | undefined,
    error: unknown,
  ) {
    const until = retryAfter(error);
    if (account && until) {
      await this.db.$transaction((tx) => this.deferAccount(tx, scope, account, until));
    }
  }
  private async available(scope: Owner & Target, selected?: string) {
    const rows = await this.discoverySources(this.db, scope);
    const options = await this.accounts.available(
      scope,
      async (id) => {
        await this.discoverySources(this.db, scope, id);
      },
      (id, error) => this.recordDelay(scope, id, error),
      selected,
    );
    const keys = new Set(
      rows.filter((row) => row.botId === scope.botId).map((row) => row.sourceKey),
    );
    return options.filter(({ option }) => !keys.has(sourceKey(scope, option.id)));
  }
  async options({ spaceId, userId }: Owner, { botId }: Target) {
    const options = await this.available({ spaceId, userId, botId });
    return options.map((entry) => entry.option);
  }
  async enable(
    { spaceId, userId }: Owner,
    input: Target & {
      optionId: string;
      consentKey?: string;
      everyMinutes?: number;
      replace: boolean;
    },
  ) {
    const scope = { spaceId, userId, botId: input.botId };
    const entry = (await this.available(scope, input.optionId)).find(
      (e) => e.option.id === input.optionId,
    );
    if (
      !entry ||
      entry.option.consent?.key !== input.consentKey ||
      (entry.binding.kind === "bot" && input.everyMinutes !== undefined)
    )
      throw new SourceUnavailable();
    await this.register(scope, input, entry.binding, entry.option.id, entry.cursor);
  }
  async calendars(owner: Owner, { account, botId }: Target & { account: MeetingCalendarAccount }) {
    const scope = { ...owner, botId };
    const verify = async () => {
      await this.discoverySources(this.db, scope, account);
    };
    await verify();
    try {
      return await (await this.reader()).personalCalendars(
        account,
        AbortSignal.timeout(20000),
        verify,
      );
    } catch (error) {
      if (error instanceof ClientError) throw error;
      await this.recordDelay(scope, account, error);
      throw new ClientError(
        "BAD_REQUEST",
        "Could not read the calendar account. Check the server and app password.",
      );
    }
  }
  async connect(
    owner: Owner,
    input: Target & {
      account: MeetingCalendarAccount;
      calendarId: string;
      everyMinutes?: number;
      replace: boolean;
    },
  ) {
    const calendar = (await this.calendars(owner, input)).find((c) => c.id === input.calendarId);
    if (!calendar) throw new SourceUnavailable();
    await this.register(
      owner,
      input,
      { kind: "calendar", account: input.account, name: calendar.name, calendarId: calendar.id },
      calendar.id,
    );
  }
  private async register(
    { spaceId, userId }: Owner,
    {
      botId,
      everyMinutes = ROUTINE_WATCH_DEFAULT_MINUTES,
      replace,
    }: Target & { everyMinutes?: number; replace: boolean },
    binding: Binding,
    identity: string,
    cursor?: string,
  ) {
    const row = { spaceId, userId, botId, id: randomUUID() };
    const sealedSource = await this.secrets.seal(row, binding);
    const key = sourceKey(row, identity);
    const wake = await this.db.$transaction(async (tx) => {
      await lockSources(tx, row);
      const existing = await this.discoverySources(tx, row, sourceAccount(binding));
      for (const old of existing) {
        if (old.botId === botId) {
          if (old.sourceKey === key)
            throw new ClientError("CONFLICT", "This source is already connected.");
          continue;
        }
        if (!replace) throw new ClientError("CONFLICT", "Confirm the change of bot first.");
        await tx.proactiveSource.delete({ where: { id: old.id } });
        await this.jobs.cancelIn(tx, jobKey(old.id));
        await this.jobs.cancelIn(tx, maintenanceKey(old.id));
      }
      if (!(await this.accounts.valid(tx, row, binding))) throw new SourceUnavailable();
      const deliveryOnly = binding.kind === "bot";
      const sealedState = await this.secrets.seal(row, {
        seen: [],
        items: [],
        cursor,
        awaitingBaseline: !("consent" in binding),
      });
      const stored = await tx.proactiveSource.create({
        data: {
          ...row,
          sourceKey: key,
          sealedSource,
          sealedState,
          everyMinutes: deliveryOnly ? null : WatchInterval.parse(everyMinutes),
          nextCheckAt: deliveryOnly ? null : new Date(),
        },
      });
      return this.schedule(tx, stored);
    });
    this.start(wake);
    await this.changed(row);
  }
  private async schedule(tx: Tx, row: SourceRow, recover = false) {
    const replaceKey = jobKey(row.id);
    if (row.paused || !row.nextCheckAt) {
      await this.jobs.cancelIn(tx, replaceKey);
      return;
    }
    const payload = { sourceId: row.id, revision: row.revision };
    const due = row.nextCheckAt.getTime() <= Date.now();
    await this.jobs.enqueueIn(tx, {
      name: "proactive.check",
      payload,
      replaceKey,
      availableAt: due && !recover ? backupAt() : row.nextCheckAt,
    });
    return due ? payload : undefined;
  }
  private start(wake: Check | undefined) {
    if (!wake) return;
    void this.check(wake).catch((error) => {
      if (error instanceof LeaseHeldError) return;
      return bestEffort(
        "recover private check",
        this.db.$transaction(async (tx) => {
          const current = await lock(tx, wake.sourceId);
          if (wake.maintenance) {
            if (current?.generation === wake.revision)
              await enqueueMaintenance(tx, this.jobs, current, new Date());
          } else if (current?.revision === wake.revision) await this.schedule(tx, current, true);
        }),
      );
    });
  }

  async change(
    { spaceId, userId }: Owner,
    { sourceId, botId, action }: Exact & { action: SourceAction },
    observed?: Pick<SourceRow, "revision" | "generation">,
  ) {
    const wake: Check | undefined = await this.db.$transaction(async (tx) => {
      const row = await lock(tx, sourceId);
      if (!row || row.botId !== botId || row.spaceId !== spaceId || row.userId !== userId)
        throw new SourceUnavailable();
      // An automatic dismissal must still describe the active source we read.
      if (observed) {
        if (
          row.generation !== observed.generation ||
          row.revision !== observed.revision ||
          row.paused ||
          row.failed
        )
          return;
        respectCooldown(row);
      }
      if (action.kind === "remove") {
        await tx.proactiveSource.delete({ where: { id: row.id } });
        await this.jobs.cancelIn(tx, jobKey(row.id));
        await this.jobs.cancelIn(tx, maintenanceKey(row.id));
        return;
      }
      await authorize(tx, row, botId);
      if (action.kind === "alerts") {
        const state = await this.secrets.snapshot(row);
        if (!state || !this.push) throw new SourceUnavailable();
        state.hours = action.hours;
        await tx.proactiveSource.update({
          where: { id: row.id },
          data: { sealedState: await this.secrets.seal(row, state) },
        });
        if (state.hours && !row.paused && !row.failed && pendingAlerts(state).length)
          return enqueueMaintenance(tx, this.jobs, row, backupAt());
        await scheduleMaintenance(tx, this.jobs, row, state);
        return;
      }
      if (action.kind === "dismiss" || action.kind === "later") {
        const state = await this.secrets.snapshot(row);
        const item = state?.items.find((i) => i.id === action.itemId);
        if (!state || !item) return;
        if (action.kind === "later")
          item.laterUntil = Math.min(item.expiresAt, Date.now() + 3600000);
        else state.items = state.items.filter((i) => i !== item);
        // A withdrawal during confirmation must leave the alert backup in place.
        if (!observed) await scheduleMaintenance(tx, this.jobs, row, state);
        await tx.proactiveSource.update({
          where: { id: row.id },
          data: { sealedState: await this.secrets.seal(row, state) },
        });
        return;
      }
      if (row.failed && !row.sealedState) throw new SourceUnavailable();
      const interval = action.kind === "interval";
      if (interval && row.everyMinutes === null) throw new SourceUnavailable();
      const everyMinutes = interval ? WatchInterval.parse(action.everyMinutes) : row.everyMinutes;
      const paused = interval ? row.paused : action.kind === "pause";
      const state = await this.secrets.snapshot(row);
      const nextCheckAt = paused
        ? null
        : interval && row.lastCheckAt && everyMinutes
          ? nextCheck(row.lastCheckAt, everyMinutes, row.notBefore, state)
          : new Date(Math.max(Date.now(), row.notBefore?.getTime() ?? 0));
      const updated = await tx.proactiveSource.update({
        where: { id: row.id },
        data: {
          paused,
          everyMinutes,
          nextCheckAt,
          revision: { increment: 1 },
          ...(!interval && { generation: { increment: 1 }, failed: false }),
        },
      });
      if (!interval) await scheduleMaintenance(tx, this.jobs, updated, state);
      return this.schedule(tx, updated);
    });
    this.start(wake);
    if (!wake?.maintenance) await this.changed({ spaceId, userId });
  }
  /** Called inside the authenticated inbox insert. Only start after its commit. */
  async recordIncoming(tx: Tx, { spaceId, userId, botId }: Owner & Target, thread: string) {
    const source = await tx.proactiveSource.findFirst({
      where: { spaceId, userId, botId, everyMinutes: null, paused: false },
    });
    if (!source) return;
    const row = await lock(tx, source.id);
    if (!row || row.paused) return;
    const state = await this.secrets.snapshot(row);
    if (!state) return;
    state.pending = [...new Set([...(state.pending ?? []), thread])];
    state.delivery = (state.delivery ?? 0) + 1;
    const updated = await tx.proactiveSource.update({
      where: { id: row.id },
      data: {
        revision: { increment: 1 },
        sealedState: await this.secrets.seal(row, state),
        nextCheckAt: new Date(
          Math.max(Date.now(), row.notBefore?.getTime() ?? 0, state.reviewAfter ?? 0),
        ),
      },
    });
    const wake = await this.schedule(tx, updated);
    return () => this.start(wake);
  }
  private async verify(row: SourceRow, binding: Binding) {
    await authorize(this.db, row, row.botId);
    const current = await this.db.proactiveSource.findFirst({
      where: {
        id: row.id,
        spaceId: row.spaceId,
        userId: row.userId,
        botId: row.botId,
        generation: row.generation,
        paused: false,
      },
      select: { notBefore: true },
    });
    if (!current || !(await this.accounts.valid(this.db, row, binding)))
      throw new SourceUnavailable();
    respectCooldown(current);
  }
  private async calendar(
    row: SourceRow,
    binding: Extract<Binding, { kind: "calendar" | "agenda" }>,
    signal: AbortSignal,
  ) {
    if (binding.kind === "calendar")
      return (await this.reader()).readPersonalCalendar(
        binding.account,
        binding.calendarId,
        Date.now(),
        signal,
        () => this.verify(row, binding),
      );
    const agenda = await this.accounts.busy(row, binding.managed, signal, () =>
      this.verify(row, binding),
    );
    return agenda.busy(binding.calendarId, Date.now());
  }
  private async notify(sourceId: string, generation: number) {
    if (!this.push) return;
    const row = await this.db.proactiveSource.findFirst({
      where: { id: sourceId, generation, paused: false, failed: false },
    });
    if (row)
      await notifyOwner(this.db, this.secrets, this.push, row, (id) =>
        this.open(row, { botId: row.botId, sourceId, itemId: id }),
      );
  }
  private async maintain(sourceId: string, generation: number) {
    // Replace the backup only after the alert attempt, using the latest state under lock.
    await this.notify(sourceId, generation);
    const row = await this.db.$transaction(async (tx) => {
      const current = await lock(tx, sourceId);
      if (!current || current.generation !== generation) return;
      const snapshot = await this.secrets.snapshot(current);
      if (!snapshot) return;
      const now = Date.now();
      snapshot.items = snapshot.items.filter((i) => i.expiresAt > now);
      snapshot.unconfirmed = snapshot.unconfirmed?.filter((i) => i.expiresAt > now);
      snapshot.notified = snapshot.notified?.filter((id) =>
        snapshot.items.some((item) => item.id === id),
      );
      if (snapshot.reviewedUntil) {
        for (const [key, until] of Object.entries(snapshot.reviewedUntil))
          if (until <= now) delete snapshot.reviewedUntil[key];
      }
      await tx.proactiveSource.update({
        where: { id: sourceId },
        data: { sealedState: await this.secrets.seal(current, snapshot) },
      });
      await scheduleMaintenance(tx, this.jobs, current, snapshot);
      return current;
    });
    if (row) await this.changed(row);
  }
  async check({ sourceId, revision, maintenance }: Check) {
    if (maintenance) return this.maintain(sourceId, revision);
    const next = await withLease(
      this.db,
      jobKey(sourceId),
      { ttlMs: 30000, signal: AbortSignal.timeout(timeout) },
      async (lease) => {
        const row = await this.db.$transaction(async (tx) => {
          const current = await lock(tx, sourceId);
          if (
            !current ||
            current.paused ||
            current.revision !== revision ||
            !current.nextCheckAt ||
            current.nextCheckAt.getTime() > Date.now()
          )
            return;
          // A retry can outlast the interval. Keep the original deadline so discovery
          // catches up as soon as the saved page or paid decision is confirmed.
          if (current.lastCheckAt && current.everyMinutes) {
            const state = await this.secrets.snapshot(current);
            if (
              state?.unconfirmed?.length ||
              ((state?.pending?.length || state?.more) && (state.reviewAfter ?? 0) <= Date.now())
            )
              return current;
          }
          return tx.proactiveSource.update({
            where: { id: sourceId },
            data: { lastCheckAt: new Date() },
          });
        });
        if (!row) return;
        const binding = await this.secrets.binding(row);
        const verify = () => this.verify(row, binding);
        let apply: ((current: Snapshot | null) => Snapshot) | undefined;
        let notBefore: Date | null = null;
        let providerDelay: Date | undefined;
        let revoked = false;
        try {
          await verify();
          if (!("consent" in binding)) {
            const events = await this.calendar(row, binding, lease.signal);
            const checked = conflicts(row.id, await this.secrets.snapshot(row), events, Date.now());
            apply = (previous) => {
              const items = checked.items.flatMap((item) => {
                const saved = previous?.items.find((i) => i.key === item.key);
                if (!saved && previous?.seen.includes(item.key)) return [];
                return [{ ...item, laterUntil: saved?.laterUntil }];
              });
              return { ...previous, awaitingBaseline: undefined, seen: checked.seen, items };
            };
          } else {
            if (!(await this.consent(row, binding, true))) throw new SourceUnavailable();
            const snapshot = await this.secrets.snapshot(row);
            if (!snapshot) throw new SourceUnavailable();
            const mail = await collectMail(
              this.accounts,
              row,
              binding,
              snapshot,
              lease.signal,
              verify,
            );
            let deferredUntil: number | undefined;
            if (mail.batch.length) {
              const checkpoint = (
                update: (
                  tx: Tx,
                  state: Snapshot,
                  current: SourceRow,
                ) => Promise<number | undefined>,
              ) =>
                this.db.$transaction(async (tx) => {
                  const current = await lock(tx, row.id);
                  if (
                    !current ||
                    current.paused ||
                    current.generation !== row.generation ||
                    !(await this.accounts.valid(tx, row, binding))
                  )
                    throw new SourceUnavailable();
                  await authorize(tx, row, row.botId);
                  const state = await this.secrets.snapshot(current);
                  if (!state) throw new SourceUnavailable();
                  const reset = await update(tx, state, current);
                  if (reset) return reset;
                  await assertLeaseHeld(tx, lease);
                  await tx.proactiveSource.update({
                    where: { id: row.id },
                    data: { sealedState: await this.secrets.seal(row, state) },
                  });
                  await scheduleMaintenance(tx, this.jobs, current, state);
                });
              const replies = await this.accounts.review.review(
                row,
                row.id,
                binding.consent,
                mail.batch,
                lease.signal,
                async () => {
                  deferredUntil = await checkpoint(async (tx, state, current) => {
                    respectCooldown(current);
                    const reset = await reserveReview(tx, row);
                    if (reset) return reset;
                    state.reviewedUntil ??= {};
                    for (const msg of mail.batch)
                      state.reviewedUntil[fingerprint(msg.id)] = msg.received + 48 * 3600000;
                  });
                  return !deferredUntil;
                },
              );
              if (replies.length) {
                // If a provider fails after billing, retry only the confirmation.
                await checkpoint(async (_tx, state) => {
                  Object.assign(state, mail.merge(state), { unconfirmed: replies });
                  return undefined;
                });
                await mail.confirm(replies);
              }
            }
            if (!(await this.consent(row, binding, true))) throw new SourceUnavailable();
            apply = (current) => mail.merge(current ?? snapshot, deferredUntil);
          }
        } catch (error) {
          revoked = error instanceof SourceUnavailable;
          providerDelay = retryAfter(error);
          notBefore = nextSourceCheck(new Date(), ROUTINE_WATCH_MIN_MINUTES, providerDelay ?? null);
        }
        const wake = await this.db.$transaction(async (tx) => {
          const account = sourceAccount(binding);
          if (account && providerDelay)
            await this.deferAccount(tx, row, account, providerDelay, sourceId);
          const current = await lock(tx, sourceId);
          if (
            !current ||
            current.paused ||
            current.generation !== row.generation ||
            !row.lastCheckAt
          )
            return;
          await assertLeaseHeld(tx, lease);
          if (revoked || !(await this.accounts.valid(tx, row, binding))) {
            await tx.proactiveSource.update({
              where: { id: sourceId },
              data: {
                failed: true,
                nextCheckAt: null,
                sealedState: null,
                generation: { increment: 1 },
              },
            });
            await this.jobs.cancelIn(tx, jobKey(sourceId));
            await this.jobs.cancelIn(tx, maintenanceKey(sourceId));
            return;
          }
          if (apply && current.notBefore && current.notBefore.getTime() > Date.now()) return;
          if (apply) await authorize(tx, row, row.botId);
          const previous = await this.secrets.snapshot(current);
          const state = apply ? apply(previous) : previous;
          const sealedState =
            state && state !== previous ? await this.secrets.seal(row, state) : current.sealedState;
          // A concurrent detail read may have received a longer provider cooldown.
          if (
            current.notBefore &&
            current.notBefore.getTime() > (notBefore?.getTime() ?? Date.now())
          )
            notBefore = current.notBefore;
          const nextCheckAt = nextCheck(row.lastCheckAt, current.everyMinutes, notBefore, state);
          const updated = await tx.proactiveSource.update({
            where: { id: sourceId },
            data: {
              failed: !apply,
              notBefore,
              sealedState,
              revision: { increment: 1 },
              nextCheckAt,
            },
          });
          await scheduleMaintenance(tx, this.jobs, updated, state);
          return this.schedule(tx, updated);
        });
        await this.changed(row);
        if (apply)
          await bestEffort(
            "notify owner of private suggestions",
            this.notify(row.id, row.generation),
          );
        return wake;
      },
    );
    this.start(next);
  }
  async open({ spaceId, userId }: Owner, { sourceId, botId, itemId }: Exact & { itemId: string }) {
    const where = { id: sourceId, spaceId, userId, botId, paused: false, failed: false };
    await authorize(this.db, { spaceId, userId }, botId);
    const row = await this.db.proactiveSource.findFirst({ where });
    if (!row || (row.notBefore && row.notBefore.getTime() > Date.now())) return null;
    const state = await this.secrets.snapshot(row);
    const item = state?.items.find((i) => i.id === itemId && visible(i, Date.now()));
    if (!state || !item) return null;
    const binding = await this.secrets.binding(row);
    const signal = AbortSignal.timeout(20000);
    const verify = () => this.verify(row, binding);
    const withdraw = () =>
      this.change(row, { botId, sourceId, action: { kind: "dismiss", itemId } }, row);
    try {
      await verify();
      if ("consent" in binding) {
        if (!item.thread || !(await this.consent(row, binding))) return null;
        const mail = await collectMail(
          this.accounts,
          row,
          binding,
          { items: [item], seen: [] },
          signal,
          verify,
        );
        if (!mail.merge({ items: [item], seen: [] }).items.length) {
          await withdraw();
          return null;
        }
      } else {
        const events = await this.calendar(row, binding, signal);
        const found = conflicts(sourceId, state, events, Date.now()).items.find(
          (i) => i.id === itemId,
        );
        if (!found) {
          await withdraw();
          return null;
        }
        Object.assign(item, found);
      }
      await verify();
      const current = await this.db.proactiveSource.findFirst({
        where: { ...where, generation: row.generation },
      });
      if (!current || !(await this.consent(row, binding))) return null;
      respectCooldown(current);
      const latest = await this.secrets.snapshot(current);
      if (!latest?.items.some((i) => i.id === itemId && visible(i, Date.now()))) return null;
      const { id, title, details, draft, expiresAt, overlapEnd, sender, subject } = item;
      return { id, title, details, draft, expiresAt, overlapEnd, sourceId, sender, subject };
    } catch (error) {
      await this.recordDelay(row, sourceAccount(binding), error);
      return null;
    }
  }
}
