import { randomUUID } from "node:crypto";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import type { BusyOccurrence } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { createDb, createThreadEvents, runAsSystem, runAsTenant } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { createConnectorStack } from "../integrations/connector-registry.js";
import { IntegrationProviderSettings } from "../integrations/integration-provider-settings.js";
import { ComposioConnector } from "../providers/integration/composio/composio-connector.js";
import { personalReader } from "../providers/integration/composio/personal-reader.js";
import { GraphileJobPublisher } from "../runs/wakeups/wakeup.js";
import { ScriptedAgentRuntime } from "../runtime/scripted-runtime.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { Accounts } from "./accounts.js";
import { createSourceReconciler } from "./maintenance.js";
import { InboxReview } from "./review.js";
import { ProactiveService } from "./service.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const account = {
  serverUrl: "https://calendar.example.test",
  username: "member@example.test",
  password: "fixture-password",
};

it.skipIf(!databaseUrl)(
  "isolates private checks, preserves the cursor through edits and fences late reads",
  async () => {
    const { prisma, pool } = createDb(databaseUrl!);
    const jobs = new GraphileJobPublisher(pool);
    const owner = { spaceId: randomUUID(), userId: randomUUID() };
    const peer = { spaceId: owner.spaceId, userId: randomUUID() };
    const org = randomUUID(),
      botId = randomUUID();
    const events = createThreadEvents(prisma);
    const runtime = new ScriptedAgentRuntime();
    const quote = "Please confirm the quantity.";
    const review = vi.spyOn(runtime, "run").mockImplementation(async function* (
      request: AgentRunRequest,
    ): AsyncIterable<AgentRuntimeEvent> {
      expect(request.tools).toEqual([]);
      expect(request.history).toEqual([]);
      expect(request.executeTool).toBeUndefined();
      expect(request.prompt).toContain(quote);
      yield {
        type: "done",
        text: JSON.stringify([
          { index: 0, quote, reason: "Quantity confirmation", draft: "I will check." },
        ]),
      };
    });
    let modelId = "fixture-model";
    let received = 0;
    let sent = false;
    let failConfirmation = false;
    let historyReads = 0;
    let rateLimited: string | undefined;
    const provider = new ComposioConnector();
    const proxyExecute = vi.fn(async ({ connectedAccountId, endpoint, parameters }) => {
      if (connectedAccountId === rateLimited)
        return { status: 429, headers: { "Retry-After": "172800" }, data: {} };
      if (connectedAccountId === "agenda") {
        const primary = { id: "owner@example.test", accessRole: "owner", summary: "Work" };
        const items = endpoint.endsWith("/calendarList")
          ? [
              { ...primary, primary: true },
              { ...primary, id: "second", summary: "Home" },
            ]
          : [];
        return { status: 200, data: { items } };
      }
      expect(connectedAccountId).toBe("selected");
      const data = {
        id: "thread",
        messages: [
          {
            id: "mail",
            threadId: "thread",
            internalDate: String(received),
            labelIds: [sent ? "SENT" : "INBOX"],
            payload: {
              mimeType: "text/plain",
              headers: [{ name: "From", value: "client@example.test" }],
              body: { data: Buffer.from(quote).toString("base64url") },
            },
          },
        ],
      };
      if (endpoint.endsWith("/profile"))
        return {
          status: 200,
          data: { historyId: received ? "2" : "1", emailAddress: "inbox@example.test" },
        };
      if (endpoint.endsWith("/messages")) return { status: 200, data: {} };
      if (endpoint.endsWith("/messages/mail")) {
        if (failConfirmation && review.mock.calls.length === 2) throw new Error("Offline");
        return { status: 200, data: data.messages[0] };
      }
      if (endpoint.endsWith("/history")) {
        historyReads++;
        const cursor = parameters.find((p: { name: string }) => p.name === "startHistoryId").value;
        return {
          status: 200,
          data:
            received && cursor === "1"
              ? {
                  historyId: "2",
                  history: [{ messagesAdded: [{ message: { threadId: "thread" } }] }],
                }
              : { historyId: cursor },
        };
      }
      return { status: 200, data };
    });
    Object.assign(provider, { personalReader: personalReader(async () => ({ proxyExecute })) });
    const settings = new IntegrationProviderSettings(
      prisma,
      new EncryptedSecretStore(randomUUID()),
      randomUUID(),
      { composio: provider },
    );
    const accounts = new Accounts(
      prisma,
      createConnectorStack(undefined, settings.providers()).connector,
      new InboxReview(prisma, runtime, async () => ({
        provider: "openai",
        id: modelId,
        connectionId: "fixture",
      })),
      "example.test",
    );
    const read = vi.fn(async (): Promise<BusyOccurrence[]> => []);
    const push = { privateSuggestions: vi.fn(async () => {}) };
    const service = new ProactiveService(
      prisma,
      jobs,
      events,
      randomUUID(),
      accounts,
      push,
      async () => ({
        personalCalendars: async () => [
          { id: "cal", name: "Team" },
          { id: "two", name: "Events" },
        ],
        readPersonalCalendar: read,
      }),
    );
    try {
      await runAsSystem("set up private suggestion fixtures", async () => {
        const createdAt = new Date();
        await prisma.organization.create({
          data: { id: org, name: "Fixture", slug: org, createdAt },
        });
        await prisma.space.create({
          data: { id: owner.spaceId, organizationId: org, name: "Fixture" },
        });
        for (const { spaceId, userId } of [owner, peer]) {
          await prisma.user.create({
            data: { id: userId, email: `${userId}@example.test`, name: "Member" },
          });
          await prisma.member.create({
            data: { id: randomUUID(), organizationId: org, userId, role: "owner", createdAt },
          });
          await prisma.spaceMember.create({
            data: {
              id: randomUUID(),
              organizationId: org,
              userId,
              spaceId,
              role: "owner",
              createdAt,
            },
          });
        }
        await prisma.bot.create({ data: { id: botId, ...owner, color: "ink", name: "Bot" } });
        await prisma.botEmailAddress.create({ data: { name: botId, botId } });
      });
      await runAsTenant(owner, async () => {
        const started = vi.spyOn(service, "check");
        const finished = async () => {
          await started.mock.results.at(-1)?.value;
        };
        const list = () => service.list(owner, { botId });
        const baseline = deferred<BusyOccurrence[]>();
        read.mockReturnValueOnce(baseline.promise);
        await service.connect(owner, { botId, account, calendarId: "cal", replace: false });
        const first = (await list()).sources[0]!;
        const sourceId = first.id;
        const get = () => prisma.proactiveSource.findUniqueOrThrow({ where: { id: sourceId } });
        await service.change(owner, {
          botId,
          sourceId,
          action: { kind: "alerts", hours: { start: 0, end: 24 } },
        });
        baseline.resolve([]);
        await finished();
        expect((await list()).sources[0]?.hours).toEqual({ start: 0, end: 24 });
        expect(first.everyMinutes).toBe(15);
        expect((await get()).sealedSource).not.toContain(account.password);
        const before = await get();
        await service.change(owner, {
          botId,
          sourceId,
          action: { kind: "interval", everyMinutes: 5 },
        });
        expect((await get()).sealedState).toBe(before.sealedState);
        expect((await get()).nextCheckAt?.getTime()).toBe(before.lastCheckAt!.getTime() + 300000);
        await service.check({ sourceId, revision: before.revision });
        expect(read).toHaveBeenCalledTimes(1);
        await service.connect(owner, {
          botId,
          account,
          calendarId: "two",
          everyMinutes: 1440,
          replace: false,
        });
        await finished();
        expect((await list()).sources.map((s) => s.everyMinutes).sort()).toEqual([1440, 5]);
        await runAsTenant(peer, async () => {
          expect(await prisma.proactiveSource.count({ where: { botId } })).toBe(0);
          await expect(service.list(peer, { botId })).rejects.toMatchObject({ kind: "NOT_FOUND" });
        });
        const due = async () => {
          const row = await prisma.proactiveSource.update({
            where: { id: sourceId },
            data: { nextCheckAt: new Date(0) },
          });
          return service.check({ sourceId, revision: row.revision });
        };
        const stranded = await prisma.proactiveSource.update({
          where: { id: sourceId },
          data: { nextCheckAt: new Date(0) },
        });
        const restore = vi.spyOn(jobs, "enqueue");
        await createSourceReconciler(prisma, jobs)();
        expect(restore).toHaveBeenCalledWith(
          expect.objectContaining({
            payload: { sourceId, revision: stranded.revision },
            keepExisting: true,
          }),
        );
        const now = Date.now();
        const overlap = [
          { id: "a", title: "A", version: "1", start: now - 60000, end: now + 600000 },
          { id: "b", title: "B", version: "1", start: now + 300000, end: now + 900000 },
        ];
        read.mockResolvedValue(overlap);
        await due();
        const item = (await list()).items[0]!;
        expect(push.privateSuggestions).toHaveBeenCalledExactlyOnceWith(
          { ...owner, botId, itemId: item.id },
          now + 300000,
        );
        expect(item.title).toBe("A");
        expect(item).not.toHaveProperty("details");
        expect(await service.open(owner, { botId, sourceId, itemId: item.id })).toMatchObject({
          details: "B",
        });
        const open = () => service.open(owner, { botId, sourceId, itemId: item.id });
        const stale = deferred<BusyOccurrence[]>(),
          reading = deferred<void>();
        read.mockImplementationOnce(() => {
          reading.resolve();
          return stale.promise;
        });
        const pending = open();
        await reading.promise;
        const cooldown = new Date(Date.now() + 30 * 60000);
        read.mockRejectedValueOnce(Object.assign(new Error("limited"), { until: cooldown }));
        expect(await open()).toBeNull();
        stale.resolve([]);
        expect(await pending).toBeNull();
        expect((await list()).items[0]?.id).toBe(item.id);
        const attempts = read.mock.calls.length;
        expect(await open()).toBeNull();
        expect(read).toHaveBeenCalledTimes(attempts);
        expect(await get()).toMatchObject({ notBefore: cooldown, nextCheckAt: cooldown });
        // Simulate the end of the provider's cooldown before the next scheduled read.
        await prisma.proactiveSource.update({ where: { id: sourceId }, data: { notBefore: null } });
        await service.change(owner, {
          botId,
          sourceId,
          action: { kind: "dismiss", itemId: item.id },
        });
        await due();
        expect((await list()).items).toHaveLength(0);
        const barrier = deferred<BusyOccurrence[]>(),
          begun = deferred<void>();
        read.mockImplementationOnce(() => {
          begun.resolve();
          return barrier.promise;
        });
        const inFlight = due();
        await begun.promise;
        await service.change(owner, {
          botId,
          sourceId,
          action: { kind: "interval", everyMinutes: 21 },
        });
        const until = new Date(Date.now() + 36 * 3600000);
        barrier.reject(Object.assign(new Error("limited"), { until }));
        await inFlight;
        expect(await get()).toMatchObject({
          everyMinutes: 21,
          notBefore: until,
          nextCheckAt: until,
        });
        await service.change(owner, {
          botId,
          sourceId,
          action: { kind: "interval", everyMinutes: 5 },
        });
        expect((await get()).nextCheckAt).toEqual(until);
        await service.change(owner, { botId, sourceId, action: { kind: "pause" } });
        expect((await get()).nextCheckAt).toBeNull();
        const beforeResume = read.mock.calls.length;
        await service.change(owner, { botId, sourceId, action: { kind: "resume" } });
        expect(await get()).toMatchObject({ failed: false, nextCheckAt: until });
        expect(read).toHaveBeenCalledTimes(beforeResume);
        expect(review).not.toHaveBeenCalled();
        const option = (await service.options(owner, { botId }))[0]!;
        await expect(
          service.enable(owner, { botId, optionId: option.id, replace: false }),
        ).rejects.toMatchObject({ kind: "NOT_FOUND" });
        await service.enable(owner, {
          botId,
          optionId: option.id,
          consentKey: option.consent!.key,
          replace: false,
        });
        const threadId = randomUUID();
        const msg = await prisma.botEmailMessage.create({
          data: {
            spaceId: owner.spaceId,
            botId,
            threadId,
            key: randomUUID(),
            fromAddress: "client@example.test",
            fromName: "Client",
            verified: true,
            subject: "Request",
            text: quote,
            replyState: "candidate",
          },
        });
        const begin = await prisma.$transaction((tx) =>
          service.recordIncoming(tx, { ...owner, botId }, threadId),
        );
        vi.useFakeTimers({ toFake: ["Date"] });
        const nowUtc = new Date();
        const reset = new Date(nowUtc);
        reset.setUTCHours(24, 0, 0, 0);
        const usage = { spaceId_userId: owner };
        await prisma.proactiveUsage.update({
          where: usage,
          data: { day: nowUtc.toISOString().slice(0, 10), reviews: 12 },
        });
        begin?.();
        await finished();
        const deferredMail = await prisma.proactiveSource.findFirstOrThrow({
          where: { ...owner, botId, everyMinutes: null },
        });
        expect(deferredMail.nextCheckAt).toEqual(reset);
        expect(deferredMail.failed).toBe(false);
        expect(review).not.toHaveBeenCalled();
        vi.setSystemTime(reset);
        await service.check({ sourceId: deferredMail.id, revision: deferredMail.revision });
        expect(await prisma.proactiveUsage.findUniqueOrThrow({ where: usage })).toMatchObject({
          reviews: 1,
        });
        const request = (await list()).items[0]!;
        expect(review).toHaveBeenCalledTimes(1);
        expect(
          await service.open(owner, { botId, itemId: request.id, sourceId: request.sourceId }),
        ).toMatchObject({ draft: "I will check." });
        // Bot mail has no periodic check to pick up a suggestion when alerts are enabled.
        vi.setSystemTime(reset.getTime() + 3600000);
        push.privateSuggestions.mockClear();
        const alerts = (start: number) =>
          service.change(owner, {
            botId,
            sourceId: request.sourceId,
            action: { kind: "alerts", hours: { start, end: 24 } },
          });
        await alerts(2);
        await finished();
        expect(push.privateSuggestions).not.toHaveBeenCalled();
        await alerts(0);
        await finished();
        expect(push.privateSuggestions).toHaveBeenCalledExactlyOnceWith(
          { ...owner, botId, itemId: request.id },
          request.expiresAt,
        );
        expect(
          await prisma.proactiveSource.findUniqueOrThrow({ where: { id: request.sourceId } }),
        ).toMatchObject({ nextCheckAt: null });
        expect(review).toHaveBeenCalledTimes(1);
        modelId = "another-model";
        expect((await list()).items).toHaveLength(0);
        modelId = "fixture-model";
        await prisma.botEmailMessage.update({
          where: { id: msg.id },
          data: { replyState: "uncertain" },
        });
        expect(
          await service.open(owner, { botId, itemId: request.id, sourceId: request.sourceId }),
        ).toBeNull();
        expect((await list()).items).toHaveLength(0);
        const linked = await prisma.connection.create({
          data: {
            ...owner,
            connectorId: "composio",
            provider: "gmail",
            providerRef: "selected",
            status: "connected",
            displayName: "Work",
          },
        });
        const gmail = (await service.options(owner, { botId })).find((o) => o.kind === "inbox")!;
        await service.enable(owner, {
          botId,
          optionId: gmail.id,
          consentKey: gmail.consent!.key,
          replace: false,
        });
        const mailbox = (await list()).sources.find((s) => s.name === "inbox@example.test")!;
        const load = () => prisma.proactiveSource.findUniqueOrThrow({ where: { id: mailbox.id } });
        await finished();
        expect(review).toHaveBeenCalledTimes(1);
        received = Date.now();
        const tick = async () => {
          const row = await prisma.proactiveSource.update({
            where: { id: mailbox.id },
            data: { nextCheckAt: new Date(0) },
          });
          await service.check({ sourceId: row.id, revision: row.revision });
        };
        await prisma.proactiveUsage.update({ where: usage, data: { reviews: 12 } });
        await tick();
        await tick();
        expect(review).toHaveBeenCalledTimes(1);
        expect((await load()).nextCheckAt?.getTime()).toBe(Date.now() + 15 * 60000);
        vi.setSystemTime(reset.getTime() + 86400000);
        failConfirmation = true;
        await tick();
        expect((await list()).items).toHaveLength(0);
        const retry = await load();
        expect(retry.failed).toBe(true);
        expect(retry.sealedState).not.toContain(quote);
        failConfirmation = false;
        await prisma.connection.create({
          data: {
            ...owner,
            connectorId: "composio",
            provider: "googlecalendar",
            providerRef: "agenda",
            status: "connected",
            displayName: "Work",
          },
        });
        // Adding a calendar must not probe Gmail while it is backing off or paused.
        const gmailCalls = () =>
          proxyExecute.mock.calls.filter(([call]) => call.connectedAccountId === "selected").length;
        const beforeSetup = gmailCalls();
        const choices = await service.options(owner, { botId });
        const agenda = choices.find((o) => o.kind === "agenda")!;
        await service.enable(owner, { botId, optionId: agenda.id, replace: false });
        await finished();
        expect(gmailCalls()).toBe(beforeSetup);
        const beforeRecovery = historyReads;
        await prisma.connection.update({
          where: { id: linked.id },
          data: { displayName: "Renamed" },
        });
        vi.setSystemTime(retry.nextCheckAt!);
        await service.check({ sourceId: retry.id, revision: retry.revision });
        await finished();
        expect(historyReads).toBe(beforeRecovery + 1);
        expect((await list()).items).toMatchObject([
          { sourceId: mailbox.id, title: "Quantity confirmation" },
        ]);
        await tick();
        expect(review).toHaveBeenCalledTimes(2);
        sent = true;
        await tick();
        expect((await list()).items).toHaveLength(0);
        const pause = { botId, sourceId: mailbox.id };
        await service.change(owner, { ...pause, action: { kind: "pause" } });
        const beforePause = gmailCalls();
        expect(await service.options(owner, { botId })).toMatchObject([
          { kind: "agenda", name: "Home · owner@example.test" },
        ]);
        expect(gmailCalls()).toBe(beforePause);
        await service.change(owner, { ...pause, action: { kind: "resume" } });
        await finished();
        // A provider can impose a new wait while switching bots. The old bot keeps it.
        const other = await prisma.bot.create({
          data: { ...owner, id: randomUUID(), color: "ink", name: "Other" },
        });
        const switchBot = () =>
          service.enable(owner, {
            botId: other.id,
            optionId: gmail.id,
            consentKey: gmail.consent!.key,
            replace: true,
          });
        rateLimited = "selected";
        await expect(switchBot()).rejects.toMatchObject({ kind: "NOT_FOUND" });
        rateLimited = undefined;
        const blockedUntil = new Date(Date.now() + 48 * 3600000);
        expect(await load()).toMatchObject({
          botId,
          notBefore: blockedUntil,
          nextCheckAt: blockedUntil,
        });
        const beforeRetry = gmailCalls();
        await expect(switchBot()).rejects.toMatchObject({ kind: "NOT_FOUND" });
        expect((await service.options(owner, { botId: other.id })).map((o) => o.kind)).toEqual([
          "agenda",
          "agenda",
        ]);
        expect(gmailCalls()).toBe(beforeRetry);
        vi.setSystemTime(blockedUntil);
        await prisma.connection.update({
          where: { id: linked.id },
          data: { providerRef: "second" },
        });
        const calls = proxyExecute.mock.calls.length;
        await tick();
        expect(proxyExecute).toHaveBeenCalledTimes(calls);
        expect(await load()).toMatchObject({ failed: true, nextCheckAt: null, sealedState: null });
        await prisma.bot.update({ where: { id: botId }, data: { archivedAt: new Date() } });
        expect(await prisma.proactiveSource.count({ where: { botId } })).toBe(0);
      });
    } finally {
      await jobs.close();
      await runAsSystem("remove private suggestion fixtures", async () => {
        await prisma.organization.deleteMany({ where: { id: org } });
        await prisma.user.deleteMany({ where: { id: { in: [owner.userId, peer.userId] } } });
      });
      await pool.end();
    }
  },
  20000,
);
