import {
  ROUTINE_EVENT_CONTAINS_MAX,
  ROUTINE_EVENT_PHRASE_MAX_LENGTH,
  ROUTINE_EVENT_WHERE_MAX,
  RoutineWatchSchema,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { JsonColumnMismatchError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalToolEvents,
  EMAIL_NOT_RECEIVED,
  eventFiltersAfterUpdate,
  resolveRoutineEvents,
  routineEventsView,
  storeBotWebhookKey,
  storedRoutineEvents,
  storedRoutinesStartedBy,
  toolEventsFromArg,
  toolWatchFilter,
} from "./routine-triggers.js";

// Cleanup of an unheld key is covered against PostgreSQL in webhook-key.postgres.test.ts.
vi.mock("../secrets/secret-persistence.js", () => ({
  persistPreparedSecret: (
    _prisma: unknown,
    _store: unknown,
    _written: unknown,
    commit: () => unknown,
  ) => commit(),
}));

const bot = { id: "bot-1", userId: "owner-1" };
const none = { webhook: false, git: false, chat: null, email: null, filters: {} };

function triggerPrisma(options: { provider?: string; address?: boolean } = {}) {
  return {
    messagingIdentity: {
      findUnique: vi.fn(async () => (options.provider ? { provider: options.provider } : null)),
    },
    botEmailAddress: {
      findUnique: vi.fn(async () => (options.address ? { botId: bot.id } : null)),
    },
  } as unknown as PrismaClient;
}

describe("toolEventsFromArg", () => {
  it("reads an object or its JSON text and drops blank fields", () => {
    expect(toolEventsFromArg({ webhook: true, chat: " ", email: null })).toEqual({
      ok: true,
      on: { ...none, webhook: true },
    });
    expect(toolEventsFromArg('{"git":true,"email":"domain"}')).toEqual({
      ok: true,
      on: { ...none, git: true, email: "domain" },
    });
    expect(
      toolEventsFromArg({
        app: {
          provider: "gmail",
          app: "gmail",
          event: "message.received",
          accountId: "acc-1",
          contains: ["invoice"],
        },
      }),
    ).toEqual({
      ok: true,
      on: {
        webhook: false,
        git: false,
        chat: null,
        email: null,
        filters: {},
        appEvents: [
          {
            kind: "app",
            provider: "gmail",
            app: "gmail",
            event: "message.received",
            accountId: "acc-1",
            contains: ["invoice"],
          },
        ],
      },
    });
  });

  it("refuses unknown fields and senders the editor does not offer", () => {
    expect(toolEventsFromArg({ cron: "0 9 * * *" })).toEqual({
      error: "on takes webhook, git, chat, email, event or app, not cron.",
    });
    expect(toolEventsFromArg({ email: "anyone" })).toEqual({
      error: 'on.email is "owner" or "domain".',
    });
    expect(toolEventsFromArg({ webhook: "yes" })).toEqual({
      error: "on.webhook and on.git are true or false.",
    });
    expect(toolEventsFromArg("not json")).toEqual({
      error: 'on must be an object like {"webhook":true}.',
    });
  });
});

describe("canonicalToolEvents", () => {
  it("keeps only the events it turns on, so padding can't hide one", () => {
    expect(canonicalToolEvents({ chat: "   ", webhook: false, email: "domain" })).toEqual({
      ok: true,
      on: { email: "domain" },
    });
    expect(canonicalToolEvents({ chat: " Slack " })).toEqual({ ok: true, on: { chat: "Slack" } });
  });

  it("shows each trigger's words as they are saved, beside that trigger", () => {
    expect(
      canonicalToolEvents({
        webhook: { contains: [" invoice ", "", "invoice", "past due"] },
        chat: { app: " Slack ", contains: "help" },
        email: "owner",
      }),
    ).toEqual({
      ok: true,
      on: {
        webhook: { contains: ["invoice", "past due"] },
        chat: { app: "Slack", contains: ["help"] },
        email: "owner",
      },
    });
    expect(canonicalToolEvents({ git: { contains: [] } })).toEqual({ ok: true, on: { git: true } });
  });

  it("refuses words the routine could not store, and a condition without its trigger", () => {
    const error = expect.stringContaining("on.webhook.contains");
    expect(canonicalToolEvents({ webhook: { contains: ["x".repeat(201)] } })).toEqual({ error });
    expect(canonicalToolEvents({ webhook: { contains: [7] } })).toEqual({ error });
    expect(canonicalToolEvents({ email: { contains: ["invoice"] } })).toEqual({
      error: "on.email needs senders beside its condition.",
    });
    expect(canonicalToolEvents({ git: { branch: "main" } })).toEqual({
      error: "on.git takes contains and where, not branch.",
    });
  });

  it("takes field conditions beside words, as the routine stores them", () => {
    expect(
      canonicalToolEvents({
        git: { where: { pull_request: 7, " branch ": ["main", " main"], result: [] } },
        email: { senders: "owner", where: { reply: false } },
      }),
    ).toEqual({
      ok: true,
      on: {
        git: { where: { pull_request: ["7"], branch: ["main"] } },
        email: { senders: "owner", where: { reply: ["false"] } },
      },
    });
    expect(canonicalToolEvents({ email: { senders: "owner", where: { to: ["me"] } } })).toEqual({
      error: "on.email.where takes from, subject, reply, authenticated, attachments, not to.",
    });
    expect(canonicalToolEvents({ webhook: { where: ["status"] } })).toEqual({
      error: expect.stringContaining(`on.webhook.where is up to ${ROUTINE_EVENT_WHERE_MAX} fields`),
    });
  });

  it("takes a description of which events count on every trigger but Git and GitHub", () => {
    expect(
      canonicalToolEvents({
        webhook: { description: " a failed payment " },
        email: { senders: "domain", description: "a customer complaint", contains: "order" },
      }),
    ).toEqual({
      ok: true,
      on: {
        webhook: { description: "a failed payment" },
        email: { senders: "domain", description: "a customer complaint", contains: ["order"] },
      },
    });
    expect(canonicalToolEvents({ webhook: { description: "x".repeat(501) } })).toEqual({
      error: "on.webhook.description is text of at most 500 characters.",
    });
    expect(canonicalToolEvents({ chat: { app: "slack", description: "a question" } })).toEqual({
      ok: true,
      on: { chat: { app: "slack", description: "a question" } },
    });
    expect(canonicalToolEvents({ git: { description: "a risky change" } })).toEqual({
      error: "on.git takes contains and where, not description.",
    });
    const event = { topic: "server.note", description: "an outage" };
    expect(canonicalToolEvents({ event })).toMatchObject({ ok: true, on: { event } });
    const app = { provider: "gmail", app: "gmail", event: "message.received", accountId: "acct-1" };
    expect(canonicalToolEvents({ webhook: { description: "a refund" }, app })).toMatchObject({
      ok: true,
      on: { webhook: { description: "a refund" }, app },
    });
    const refund = { ...app, description: "a refund" };
    expect(canonicalToolEvents({ app: refund })).toMatchObject({ ok: true, on: { app: refund } });
    expect(canonicalToolEvents({ app: { ...refund, provider: "github", app: "github" } })).toEqual({
      error: expect.stringContaining("can't be narrowed by a description"),
    });
  });

  it("reads a body field named like an object's member as a field, not a crash", () => {
    expect(canonicalToolEvents({ webhook: { where: { constructor: ["x"] } } })).toEqual({
      ok: true,
      on: { webhook: { where: { constructor: ["x"] } } },
    });
    expect(canonicalToolEvents({ webhook: JSON.parse('{"where":{"__proto__":["x"]}}') })).toEqual({
      error: expect.stringContaining(`on.webhook.where is up to ${ROUTINE_EVENT_WHERE_MAX} fields`),
    });
  });

  it("states the limits the routine stores words under", () => {
    const long = "x".repeat(ROUTINE_EVENT_PHRASE_MAX_LENGTH + 1);
    expect(canonicalToolEvents({ webhook: { contains: [long] } })).toEqual({
      error: expect.stringContaining(
        `up to ${ROUTINE_EVENT_CONTAINS_MAX} words or phrases, each at most ${ROUTINE_EVENT_PHRASE_MAX_LENGTH} characters`,
      ),
    });
  });

  it("keeps an empty object, which removes events on an update, apart from no on at all", () => {
    expect(canonicalToolEvents({})).toEqual({ ok: true, on: {} });
    expect(canonicalToolEvents(undefined)).toEqual({ ok: true, on: undefined });
  });
});

describe("resolveRoutineEvents", () => {
  it("starts only the bot creator's routines from events", async () => {
    const prisma = triggerPrisma();
    expect(
      await resolveRoutineEvents({ prisma }, bot, "member-2", { ...none, webhook: true }),
    ).toEqual({ error: "Only the bot's creator can start its routines from events." });
    // Without events, anyone's routine is fine.
    expect(await resolveRoutineEvents({ prisma }, bot, "member-2", none)).toMatchObject({
      ok: true,
    });
  });

  it("takes the chat app this bot is connected to, by its name", async () => {
    const connected = { prisma: triggerPrisma({ provider: "slack" }) };
    expect(
      await resolveRoutineEvents(connected, bot, "owner-1", { ...none, chat: "Slack" }),
    ).toEqual({
      ok: true,
      events: {
        webhookEnabled: false,
        githubEnabled: false,
        messageProvider: "slack",
        emailSenders: null,
        eventFilters: {},
      },
    });
    expect(
      await resolveRoutineEvents(connected, bot, "owner-1", { ...none, chat: "Telegram" }),
    ).toEqual({ error: "This bot's chat app is Slack, not Telegram." });
    expect(
      await resolveRoutineEvents({ prisma: triggerPrisma() }, bot, "owner-1", {
        ...none,
        chat: "Slack",
      }),
    ).toEqual({ error: "This bot is not connected to a chat app. The user connects one first." });
  });

  it("needs a server that receives mail and a bot address for email", async () => {
    const email = { ...none, email: "owner" as const };
    expect(
      await resolveRoutineEvents(
        { prisma: triggerPrisma({ address: true }) },
        bot,
        "owner-1",
        email,
      ),
    ).toEqual({ error: EMAIL_NOT_RECEIVED });
    expect(
      await resolveRoutineEvents(
        { prisma: triggerPrisma(), inboundEmailDomain: "bots.example.com" },
        bot,
        "owner-1",
        email,
      ),
    ).toEqual({ error: "Choose an email address for this bot first." });
    expect(
      await resolveRoutineEvents(
        { prisma: triggerPrisma({ address: true }), inboundEmailDomain: "bots.example.com" },
        bot,
        "owner-1",
        email,
      ),
    ).toMatchObject({ ok: true, events: { emailSenders: "owner" } });
  });
});

describe("routineEventsView", () => {
  it("names the chat app, puts each condition beside its trigger and leaves out events that are off", () => {
    expect(
      routineEventsView({
        webhookEnabled: true,
        githubEnabled: false,
        messageProvider: "slack",
        emailSenders: "domain",
        eventFilters: { chat: { contains: ["invoice"] } },
      }),
    ).toEqual({ webhook: true, chat: { app: "Slack", contains: ["invoice"] }, email: "domain" });
  });
});

it("normalizes the words of a watch condition", () => {
  const tracked = { kind: "tool", tool: "mail_search", track: ["id"], contains: " refund " };
  expect(toolWatchFilter(tracked, RoutineWatchSchema.parse(tracked))).toEqual({
    filter: { contains: ["refund"] },
  });
});

describe("storedRoutineEvents", () => {
  it("stops on stored email senders or a watch it cannot read, never saving them back as none", () => {
    const row = {
      id: "routine-1",
      webhookEnabled: true,
      githubEnabled: false,
      messageProvider: null,
      emailSenders: null,
      eventFilters: { webhook: { contains: ["deploy"] } },
      watch: null,
    };
    expect(() => storedRoutineEvents({ ...row, emailSenders: "everyone" })).toThrow(
      JsonColumnMismatchError,
    );
    // Removing the webhook rewrites the conditions, which an unreadable watch must not decide.
    expect(() =>
      eventFiltersAfterUpdate({ ...row, watch: { kind: "teleport" } }, undefined, {
        ...row,
        webhookEnabled: false,
      }),
    ).toThrow(JsonColumnMismatchError);
  });
});

describe("eventFiltersAfterUpdate", () => {
  // A change trigger whose stored settings no longer read, as the watch tick pauses it.
  const broken = {
    id: "routine-1",
    webhookEnabled: true,
    githubEnabled: false,
    messageProvider: null,
    emailSenders: null,
    eventFilters: { webhook: { contains: ["deploy"] }, watch: { contains: ["refund"] } },
    watch: { kind: "teleport" },
  };
  const tracked = { kind: "tool", tool: "mail_search", track: ["id"] };

  it("leaves the conditions alone on an edit that keeps an unreadable watch", () => {
    expect(eventFiltersAfterUpdate(broken, undefined, { ...broken, watch: null })).toBeUndefined();
  });

  it("drops an unreadable watch's condition when the update replaces the watch", () => {
    const replaced = (watch: typeof tracked | null) =>
      eventFiltersAfterUpdate(broken, undefined, { ...broken, watch }, true);
    expect(replaced(null)).toEqual({ webhook: { contains: ["deploy"] } });
    expect(replaced({ kind: "files" } as never)).toEqual({ webhook: { contains: ["deploy"] } });
    expect(replaced(tracked)).toBeUndefined();
  });

  it("drops a chat condition when the routine switches chat apps, unless one is sent", () => {
    const chatted = {
      ...broken,
      webhookEnabled: false,
      messageProvider: "slack",
      eventFilters: { chat: { where: { from: ["U123"] } } },
      watch: null,
    };
    const switched = { ...chatted, messageProvider: "teams" };
    expect(eventFiltersAfterUpdate(chatted, undefined, switched)).toEqual({});
    expect(eventFiltersAfterUpdate(chatted, undefined, chatted)).toBeUndefined();
    const requested = { chat: { contains: ["standup"] } };
    expect(eventFiltersAfterUpdate(chatted, requested, switched)).toEqual(requested);
  });

  it("saves the conditions sent with a watch that replaces an unreadable one", () => {
    const requested = { watch: { contains: ["invoice"] } };
    expect(eventFiltersAfterUpdate(broken, requested, { ...broken, watch: tracked }, true)).toEqual(
      requested,
    );
  });
});

describe("storedRoutinesStartedBy", () => {
  it("starts no routine whose stored condition cannot be read, rather than one with none", () => {
    const every = { id: "every", eventFilters: {} };
    const damaged = { id: "damaged", eventFilters: { webhook: { contains: "invoice" } } };
    expect(storedRoutinesStartedBy([every, damaged], "webhook", { text: "lunch" })).toEqual([
      every,
    ]);
  });
});

describe("storeBotWebhookKey", () => {
  const target = { id: "bot-1", spaceId: "space-1", userId: "owner-1" };
  const context = {
    operationId: "test",
    traceId: "test",
    spaceId: "space-1",
    userId: "owner-1",
    signal: new AbortController().signal,
  };

  function keyPrisma(current: string | null, locked: string | null = current) {
    const tx = {
      $queryRaw: vi.fn(async () => [{ webhookSecretId: locked }]),
      secret: { create: vi.fn(), deleteMany: vi.fn() },
      bot: { update: vi.fn() },
    };
    const prisma = {
      bot: { findUnique: vi.fn(async () => ({ webhookSecretId: current })) },
      $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
    } as unknown as PrismaClient;
    const put = vi.fn(async () => ({ id: "secret-new", ciphertext: "sealed", ref: "sealed" }));
    return { prisma, tx, put };
  }

  const store = (put: ReturnType<typeof keyPrisma>["put"]) => ({
    put,
    delete: vi.fn(async () => undefined),
    isRemote: () => false,
  });

  it("keeps a key the bot already has unless asked to replace it", async () => {
    const { prisma, put } = keyPrisma("secret-old");
    expect(
      await storeBotWebhookKey({ prisma, secretStore: store(put) }, target, context, {
        replace: false,
      }),
    ).toBeNull();
    expect(put).not.toHaveBeenCalled();
  });

  it("saves a new key, and saves none when another landed first", async () => {
    const fresh = keyPrisma(null);
    const key = await storeBotWebhookKey(
      { prisma: fresh.prisma, secretStore: store(fresh.put) },
      target,
      context,
      { replace: false },
    );
    expect(key).toMatch(/^[\w-]{43}$/);
    expect(fresh.tx.secret.create).toHaveBeenCalledWith({
      data: {
        id: "secret-new",
        userId: "owner-1",
        spaceId: "space-1",
        kind: "webhook",
        ciphertext: "sealed",
      },
    });
    expect(fresh.tx.bot.update).toHaveBeenCalledWith({
      where: { id: "bot-1" },
      data: { webhookSecretId: "secret-new" },
    });

    const raced = keyPrisma(null, "secret-other");
    expect(
      await storeBotWebhookKey(
        { prisma: raced.prisma, secretStore: store(raced.put) },
        target,
        context,
        { replace: false },
      ),
    ).toBeNull();
    expect(raced.tx.secret.create).not.toHaveBeenCalled();
  });

  it("rotates and deletes the previous key when replacing", async () => {
    const { prisma, tx, put } = keyPrisma("secret-old");
    await storeBotWebhookKey({ prisma, secretStore: store(put) }, target, context, {
      replace: true,
    });
    expect(tx.secret.deleteMany).toHaveBeenCalledWith({
      where: { id: "secret-old", spaceId: "space-1", userId: "owner-1", kind: "webhook" },
    });
  });
});
