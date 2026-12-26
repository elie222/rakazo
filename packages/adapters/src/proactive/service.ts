import { randomUUID } from "node:crypto";
import type { BackgroundJobPayloads, JobPublisher } from "@rakazo/adapter-kit";
import type { MeetingCalendarAccount, ProactiveOverview, SourceAction } from "@rakazo/contracts";
import { ROUTINE_WATCH_DEFAULT_MINUTES, WatchInterval } from "@rakazo/contracts";
import { ClientError, nextSourceCheck } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { accountDeactivated, assertLeaseHeld, LeaseHeldError, withLease } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { ExpoPushProvider } from "../notifications/expo-push.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import type { Accounts } from "./accounts.js";
import { notifyOwner } from "./alerts.js";
import { collectMail, reserveReview } from "./inbox.js";
import { maintenanceKey, scheduleMaintenance } from "./maintenance.js";
import type { Binding, Owner, Pending, Snapshot, SourceRow } from "./state.js";
import { conflicts, fingerprint, SourceSecrets, visible } from "./state.js";

type Tx = Prisma.TransactionClient;
type Target = { botId: string };
type Exact = Target & { sourceId: string };
type Check = BackgroundJobPayloads["proactive.check"];
const timeout = 60000;
const jobKey = (id: string) => `proactive.check:${id}`;
function retryAfter(error: unknown) {
  return error instanceof Error && "until" in error && error.until instanceof Date
    ? error.until
    : undefined;
}

export function proactiveScope(spaceId: string, userId: string) {
  return `proactive:${JSON.stringify([spaceId, userId])}`;
}
class SourceUnavailable extends ClientError {
  constructor() {
    super("NOT_FOUND", "This personal source is unavailable.");
  }
}
async function authorize(db: Tx, { spaceId, userId }: Owner, botId: string) {
  const bot = await db.bot.findFirst({
    where: {
      id: botId,
      spaceId,
      userId,
      archivedAt: null,
      space: { pausedAt: null, deletingAt: null, memberships: { some: { userId } } },
    },
    select: { id: true },
  });
  if (!bot || (await accountDeactivated(db, userId))) throw new SourceUnavailable();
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
  private async consent(row: SourceRow, binding: Binding) {
    if (!("consent" in binding)) return true;
    try {
      return (await this.accounts.review.recipient(row)).consent.key === binding.consent;
    } catch {
      return false;
    }
  }
  async options({ spaceId, userId }: Owner, { botId }: Target) {
    const scope = { spaceId, userId, botId };
    const verify = () => authorize(this.db, scope, botId);
    await verify();
    return (await this.accounts.available(scope, verify)).map((entry) => entry.option);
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
    const verify = () => authorize(this.db, scope, scope.botId);
    await verify();
    const entry = (await this.accounts.available(scope, verify)).find(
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
    await authorize(this.db, owner, botId);
    try {
      return await (await this.reader()).personalCalendars(account, AbortSignal.timeout(20000));
    } catch {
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
    const sourceKey = fingerprint([spaceId, userId, identity]);
    const wake = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM space_members WHERE "spaceId"=${spaceId} AND "userId"=${userId} FOR UPDATE`;
      await authorize(tx, row, botId);
      const existing = await tx.proactiveSource.findMany({ where: { spaceId, userId } });
      for (const old of existing) {
        if (old.botId === botId) {
          if (old.sourceKey === sourceKey)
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
      const sealedState =
        "consent" in binding ? await this.secrets.seal(row, { seen: [], items: [], cursor }) : null;
      const stored = await tx.proactiveSource.create({
        data: {
          ...row,
          sourceKey,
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
      availableAt: due && !recover ? new Date(Date.now() + timeout + 15000) : row.nextCheckAt,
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
          if (current?.revision === wake.revision) await this.schedule(tx, current, true);
        }),
      );
    });
  }

  async change(
    { spaceId, userId }: Owner,
    { sourceId, botId, action }: Exact & { action: SourceAction },
  ) {
    const wake = await this.db.$transaction(async (tx) => {
      const row = await lock(tx, sourceId);
      if (!row || row.botId !== botId || row.spaceId !== spaceId || row.userId !== userId)
        throw new SourceUnavailable();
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
        await scheduleMaintenance(tx, this.jobs, row, state);
        await tx.proactiveSource.update({
          where: { id: row.id },
          data: { sealedState: await this.secrets.seal(row, state) },
        });
        return;
      }
      if (action.kind === "dismiss" || action.kind === "later") {
        const state = await this.secrets.snapshot(row);
        const item = state?.items.find((i) => i.id === action.itemId);
        if (!state || !item) return;
        if (action.kind === "later")
          item.laterUntil = Math.min(item.expiresAt, Date.now() + 3600000);
        else state.items = state.items.filter((i) => i !== item);
        await scheduleMaintenance(tx, this.jobs, row, state);
        await tx.proactiveSource.update({
          where: { id: row.id },
          data: { sealedState: await this.secrets.seal(row, state) },
        });
        return;
      }
      const interval = action.kind === "interval";
      if (interval && row.everyMinutes === null) throw new SourceUnavailable();
      const everyMinutes = interval ? WatchInterval.parse(action.everyMinutes) : row.everyMinutes;
      const paused = interval ? row.paused : action.kind === "pause";
      const nextCheckAt = paused
        ? null
        : interval && row.lastCheckAt && everyMinutes
          ? nextSourceCheck(row.lastCheckAt, everyMinutes, row.notBefore)
          : new Date(Math.max(Date.now(), row.notBefore?.getTime() ?? 0));
      const updated = await tx.proactiveSource.update({
        where: { id: row.id },
        data: {
          paused,
          everyMinutes,
          nextCheckAt,
          revision: { increment: 1 },
          ...(!interval && { generation: { increment: 1 }, failed: !paused }),
        },
      });
      if (!interval)
        await scheduleMaintenance(tx, this.jobs, updated, await this.secrets.snapshot(updated));
      return this.schedule(tx, updated);
    });
    this.start(wake);
    await this.changed({ spaceId, userId });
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
    if (
      !(await this.db.proactiveSource.findFirst({
        where: {
          id: row.id,
          spaceId: row.spaceId,
          userId: row.userId,
          botId: row.botId,
          generation: row.generation,
          paused: false,
        },
        select: { id: true },
      })) ||
      !(await this.accounts.valid(this.db, row, binding))
    )
      throw new SourceUnavailable();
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
      );
    const agenda = await this.accounts.busy(row, binding.managed, signal, () =>
      this.verify(row, binding),
    );
    return agenda.busy(binding.calendarId, Date.now());
  }
  private async maintain(sourceId: string, generation: number) {
    const row = await this.db.$transaction(async (tx) => {
      const current = await lock(tx, sourceId);
      if (!current || current.generation !== generation) return;
      const snapshot = await this.secrets.snapshot(current);
      if (!snapshot) return;
      const now = Date.now();
      snapshot.items = snapshot.items.filter((i) => i.expiresAt > now);
      snapshot.notified = snapshot.notified?.filter((id) =>
        snapshot.items.some((item) => item.id === id),
      );
      if (snapshot.forgetAt && snapshot.forgetAt <= now) {
        snapshot.seen = [];
        delete snapshot.forgetAt;
      }
      await tx.proactiveSource.update({
        where: { id: sourceId },
        data: { sealedState: await this.secrets.seal(current, snapshot) },
      });
      await scheduleMaintenance(tx, this.jobs, current, snapshot);
      return current;
    });
    if (!row) return;
    await this.changed(row);
    if (this.push && !row.paused && !row.failed)
      await notifyOwner(this.db, this.secrets, this.push, row, (id) =>
        this.open(row, { botId: row.botId, sourceId, itemId: id }),
      );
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
              return { ...previous, seen: checked.seen, items };
            };
          } else {
            if (!(await this.consent(row, binding))) throw new SourceUnavailable();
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
            let replies: Pending[] = [];
            let deferredUntil: number | undefined;
            if (mail.batch.length) {
              deferredUntil = await this.db.$transaction(async (tx) => {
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
                const reset = await reserveReview(tx, row);
                if (reset) return reset;
                state.forgetAt ??= Date.now() + 30 * 86400000;
                state.seen = [...state.seen, ...mail.batch.map((msg) => fingerprint(msg.id))].slice(
                  -256,
                );
                await assertLeaseHeld(tx, lease);
                await tx.proactiveSource.update({
                  where: { id: row.id },
                  data: { sealedState: await this.secrets.seal(row, state) },
                });
                await scheduleMaintenance(tx, this.jobs, current, state);
              });
              if (!deferredUntil) {
                replies = await this.accounts.review.review(
                  row,
                  row.id,
                  binding.consent,
                  mail.batch,
                  lease.signal,
                  verify,
                );
                await mail.confirm(replies);
              }
            }
            if (!(await this.consent(row, binding))) throw new SourceUnavailable();
            apply = (current) => mail.merge(current ?? snapshot, replies, deferredUntil);
          }
        } catch (error) {
          notBefore = retryAfter(error) ?? new Date(Date.now() + 300000);
        }
        const wake = await this.db.$transaction(async (tx) => {
          const current = await lock(tx, sourceId);
          if (
            !current ||
            current.paused ||
            current.generation !== row.generation ||
            !row.lastCheckAt
          )
            return;
          const previous = await this.secrets.snapshot(current);
          if (apply) {
            await authorize(tx, row, row.botId);
            if (!(await this.accounts.valid(tx, row, binding))) {
              await tx.proactiveSource.update({
                where: { id: sourceId },
                data: { failed: true, nextCheckAt: null, sealedState: null },
              });
              await this.jobs.cancelIn(tx, jobKey(sourceId));
              return;
            }
          }
          const state = apply ? apply(previous) : previous;
          const sealedState =
            state && state !== previous ? await this.secrets.seal(row, state) : current.sealedState;
          await assertLeaseHeld(tx, lease);
          // A concurrent detail read may have received a longer provider cooldown.
          if (
            current.notBefore &&
            current.notBefore.getTime() > (notBefore?.getTime() ?? Date.now())
          )
            notBefore = current.notBefore;
          const nextCheckAt = current.everyMinutes
            ? nextSourceCheck(row.lastCheckAt, current.everyMinutes, notBefore)
            : (notBefore ??
              (state?.pending?.length ? new Date(state.reviewAfter ?? Date.now()) : null));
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
        if (this.push && apply)
          await bestEffort(
            "notify owner of private suggestions",
            notifyOwner(this.db, this.secrets, this.push, row, (id) =>
              this.open(row, { botId: row.botId, sourceId: row.id, itemId: id }),
            ),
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
        if (!mail.merge({ items: [item], seen: [] }, []).items.length) {
          await this.change(row, { botId, sourceId, action: { kind: "dismiss", itemId } });
          return null;
        }
      } else {
        const events = await this.calendar(row, binding, signal);
        const found = conflicts(sourceId, state, events, Date.now()).items.find(
          (i) => i.id === itemId,
        );
        if (!found) {
          await this.change(row, { botId, sourceId, action: { kind: "dismiss", itemId } });
          return null;
        }
        Object.assign(item, found);
      }
      await verify();
      const current = await this.db.proactiveSource.findFirst({
        where: { ...where, generation: row.generation },
      });
      if (!current || !(await this.consent(row, binding))) return null;
      const latest = await this.secrets.snapshot(current);
      if (!latest?.items.some((i) => i.id === itemId && visible(i, Date.now()))) return null;
      const { id, title, details, draft, expiresAt, overlapEnd } = item;
      return { id, title, details, draft, expiresAt, overlapEnd, sourceId };
    } catch (error) {
      const until = retryAfter(error);
      if (until) {
        await this.db.$transaction(async (tx) => {
          const current = await lock(tx, sourceId);
          if (
            !current ||
            current.generation !== row.generation ||
            current.paused ||
            (current.notBefore && current.notBefore >= until)
          )
            return;
          const updated = await tx.proactiveSource.update({
            where: { id: sourceId },
            data: {
              notBefore: until,
              nextCheckAt:
                current.nextCheckAt && current.nextCheckAt > until ? current.nextCheckAt : until,
              revision: { increment: 1 },
            },
          });
          await this.schedule(tx, updated);
        });
      }
      return null;
    }
  }
}
