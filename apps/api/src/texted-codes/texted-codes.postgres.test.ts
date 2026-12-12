import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { JobPublisher, NotificationMessage, NotificationProvider } from "@rakazo/adapter-kit";
import {
  createRunSecretWriter,
  EncryptedSecretStore,
  InMemoryRealtimeFanout,
} from "@rakazo/adapters";
import type { Actor, ChatAlert, MessageBlock } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  bootstrapUserSpace,
  createDb,
  createThreadEvents,
  deleteRunSecretsInTransaction,
  holdComputerForCodeCard,
  installSecurityEventStore,
  memberComputerScopeKey,
  pauseRunForInput,
  runAsSystem,
  runAsTenant,
  runCodeKind,
  runCodeOfferKind,
  spaceIsShared,
} from "@rakazo/db";
import type { TestSink } from "@rakazo/logging";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";
import { dropHeldCodes } from "./texted-code-delivery.js";
import type { TextedCodeDeps } from "./texted-code-gates.js";
import {
  mountTextedCodeRoutes,
  relayRequestSignature,
  startTextedCodeSweep,
  TEXTED_CODE_RELAY_KEY_KIND,
  windowsDigest,
} from "./texted-code-http.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

const ORIGIN = "https://login.finch.example.test";
const HOST = "login.finch.example.test";
const SITE = "example.test";
const ARMED = "/api/v1/texted-codes/armed";
const CODES = "/api/v1/texted-codes/codes";
const MINUTE = 60_000;

type Person = { userId: string; spaceId: string; actor: Actor };
type Pairing = { relayId: string; key: Buffer; serverKey: Buffer };
type Card = Awaited<ReturnType<typeof codeCard>>;

let system: PrismaClient;
let secretStore: EncryptedSecretStore;
let sequence = 0;

/** A computer of the bot's own that this server runs. */
function dedicatedComputer(owner: Person) {
  return system.computer.create({
    data: {
      spaceId: owner.spaceId,
      userId: owner.userId,
      scopeKey: `tcr-${randomUUID()}`,
      homeKey: `tcr-${randomUUID()}`,
      kind: "docker",
      scope: "dedicated",
    },
  });
}

async function codeCard(
  owner: Person,
  options: {
    origin?: string;
    fillOrigin?: string;
    trigger?: string;
    sourceMessageId?: string;
    fill?: boolean;
    complete?: boolean;
    fillAgoMs?: number;
    cardAgoMs?: number;
    consumed?: boolean;
    status?: string;
    /** The kinds of steps of the browser_act call that completed the login. */
    loginSteps?: string[];
    /** The fields of the saved login that call typed; one per fill_secret step by default. */
    loginFields?: string[];
    /**
     * Tool calls between that call and the card's request_secret (browser_act with its steps). An
     * `id` of "login" repeats the login call's execution id.
     */
    between?: Array<{ name: string; steps?: string[]; id?: "login" }>;
    /**
     * Tool calls before the login's completing call: the earlier pages of a login typed over
     * several calls (`partial`), and what came between them.
     */
    before?: Array<{ name: string; steps?: string[]; partial?: boolean; id?: string }>;
    /** The computer the bot is on; a new one of its own by default. */
    computerId?: string;
  } = {},
) {
  const n = ++sequence;
  const origin = options.origin ?? ORIGIN;
  const now = Date.now();
  const computerId = options.computerId ?? (await dedicatedComputer(owner)).id;
  const bot = await system.bot.create({
    data: {
      spaceId: owner.spaceId,
      userId: owner.userId,
      name: `Scout ${n}`,
      color: "blue",
      computerId,
    },
  });
  const thread = await system.thread.create({
    data: {
      spaceId: owner.spaceId,
      botId: bot.id,
      userId: owner.userId,
      nextMessageSeq: 2,
      nextEventSeq: 100,
    },
  });
  const task = await system.task.create({
    data: {
      spaceId: owner.spaceId,
      userId: owner.userId,
      botId: bot.id,
      threadId: thread.id,
      prompt: "Sign in to the fixture bank.",
      status: "running",
    },
  });
  const run = await system.run.create({
    data: {
      spaceId: owner.spaceId,
      userId: owner.userId,
      botId: bot.id,
      threadId: thread.id,
      taskId: task.id,
      status: options.status ?? "waiting_input",
      trigger: options.trigger ?? "user",
      sourceMessageId: options.sourceMessageId,
    },
  });
  await system.externalEffect.create({
    data: {
      spaceId: owner.spaceId,
      runId: run.id,
      kind: "request_secret",
      idempotencyKey: `tcr-${run.id}`,
      status: "intended",
      request: {},
    },
  });
  const vault = await system.vaultCredential.create({
    data: {
      id: randomUUID(),
      userId: owner.userId,
      name: `finch-${n}`,
      origin: options.fillOrigin ?? origin,
      auth: { type: "login" },
      ciphertext: "fixture",
    },
  });
  const cardAt = new Date(now - (options.cardAgoMs ?? 30_000));
  const loginSteps = options.loginSteps ?? ["fill_secret", "fill_secret", "click"];
  // The fields of the saved login a call typed, one per fill_secret step, as the recorder writes.
  const fieldsOf = (steps: string[] = []) =>
    steps.filter((kind) => kind === "fill_secret").map((_, index) => `Field ${index + 1}`);
  const fill =
    options.fill === false
      ? null
      : await system.runLoginFill.create({
          data: {
            runId: run.id,
            userId: owner.userId,
            spaceId: owner.spaceId,
            vaultCredentialId: vault.id,
            origin: options.fillOrigin ?? origin,
            fields: options.loginFields ?? fieldsOf(loginSteps),
            filledAt: new Date(cardAt.getTime() - (options.fillAgoMs ?? 30_000)),
            complete: options.complete ?? true,
            consumedAt: options.consumed ? new Date() : null,
            executionId: `exec-login-${n}`,
            combinedFrom: (options.before ?? []).flatMap((call, index) =>
              call.partial ? [`exec-before-${n}-${index}`] : [],
            ),
            computerId,
          },
        });
  // The earlier pages of a login typed over several calls, each recorded on its own.
  for (const [index, call] of (fill ? (options.before ?? []) : []).entries())
    if (call.partial)
      await system.runLoginFill.create({
        data: {
          runId: run.id,
          userId: owner.userId,
          spaceId: owner.spaceId,
          vaultCredentialId: vault.id,
          origin: options.fillOrigin ?? origin,
          fields: fieldsOf(call.steps),
          filledAt: new Date(fill!.filledAt.getTime() - 20_000),
          executionId: `exec-before-${n}-${index}`,
          computerId,
        },
      });
  // What the run recorded, as the executor and the page browser write it: the login's call, the
  // calls after it, then the card's request_secret.
  let eventSeq = 1;
  const toolCall = async (name: string, executionId: string, steps?: string[]) => {
    await system.event.create({
      data: {
        spaceId: owner.spaceId,
        threadId: thread.id,
        botId: bot.id,
        runId: run.id,
        seq: eventSeq++,
        type: "agent.tool.called",
        payload: { name, executionId },
      },
    });
    if (steps)
      await system.runBrowserAct.create({
        data: {
          runId: run.id,
          userId: owner.userId,
          spaceId: owner.spaceId,
          executionId,
          kinds: steps,
          computerId,
        },
      });
  };
  for (const [index, call] of (options.before ?? []).entries())
    await toolCall(call.name, call.id ?? `exec-before-${n}-${index}`, call.steps);
  await toolCall("browser_act", `exec-login-${n}`, loginSteps);
  for (const [index, call] of (options.between ?? []).entries())
    await toolCall(
      call.name,
      call.id === "login" ? `exec-login-${n}` : `exec-between-${n}-${index}`,
      call.steps,
    );
  await toolCall("request_secret", `exec-card-${n}`);
  const blocks: MessageBlock[] = [
    {
      kind: "ask",
      text: `Code for ${new URL(origin).host}`,
      input: "secret",
      purpose: "otp",
      oneTimeCode: { origin },
      status: "pending",
    },
  ];
  const message = await system.message.create({
    data: {
      threadId: thread.id,
      seq: 1,
      role: "bot",
      botId: bot.id,
      runId: run.id,
      blocks,
      createdAt: cardAt,
    },
  });
  await system.event.create({
    data: {
      spaceId: owner.spaceId,
      threadId: thread.id,
      botId: bot.id,
      runId: run.id,
      seq: eventSeq++,
      type: "thread.message.created",
      payload: { messageId: message.id, role: "bot", blocks },
    },
  });
  return { bot, thread, run, vault, fill, message, computerId };
}

describePostgres("texted codes from a paired relay (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const users: string[] = [];
  const codes: string[] = [];
  const pushes: NotificationMessage[] = [];
  const alerts: ChatAlert[] = [];
  const woken: string[] = [];
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let deps: TextedCodeDeps;
  let relayApp: Hono;
  let confirmed = true;
  let sink: TestSink;
  let rpcHandler: RPCHandler<Record<string, unknown>>;

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    system = asSystem(prisma);
    secretStore = new EncryptedSecretStore("test-only-encryption-key");
    installSecurityEventStore(prisma);
    sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", level: "debug", sinks: [sink] }));
    const events = createThreadEvents(prisma, new InMemoryRealtimeFanout(), {
      runSecretWriter: createRunSecretWriter(secretStore),
    });
    const jobs: JobPublisher = {
      enqueue: async (job) => {
        if (job.name === "run.continue") woken.push(job.payload.runId);
      },
      enqueueIn: async () => undefined,
      enqueueManyIn: async () => undefined,
      cancelIn: async () => undefined,
      cancel: async () => undefined,
      close: async () => undefined,
    };
    const notifications: NotificationProvider = {
      describe: () => ({
        id: "test",
        kind: "notifications",
        contractVersion: "1.0.0",
        adapterVersion: "1.0.0",
        capabilities: { push: true, email: false },
      }),
      send: async (message: NotificationMessage) => {
        pushes.push(message);
      },
    };
    deps = {
      prisma,
      secrets: secretStore,
      events: {
        ...events,
        publishChatAlert: async (_userId, alert) => {
          alerts.push(alert);
        },
      },
      jobs,
      notifications,
    };
    relayApp = new Hono();
    relayApp.use("/api/v1/texted-codes/*", (_c, next) => runAsSystem("texted code relay", next));
    mountTextedCodeRoutes(relayApp, deps);
    rpcHandler = new RPCHandler(
      createRouter({
        ...deps,
        auth: { hasRecentIdentityConfirmation: async () => confirmed },
        env: {
          agentRuntime: "scripted",
          defaultProvider: "fixture",
          defaultModel: "fixture-model",
          sandboxProvider: "fake",
        },
      } as unknown as RouterDeps),
      // Errors are answered as the app answers them, so a typed refusal keeps its status.
      { clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))] },
    );
  });

  afterAll(async () => {
    if (!db) return;
    installSecurityEventStore(undefined);
    installLogger(createLogger({ service: "rakazo-api", level: "off", sinks: [] }));
    await system.organization.deleteMany({
      where: { members: { some: { userId: { in: users } } } },
    });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
    await db.pool.end();
  });

  /** A person with Texted codes on in Labs, unless `labs` says otherwise. */
  async function person(label: string, labs: string[] = ["texted_codes"]): Promise<Person> {
    // The sequence first: a user's own org is named after the start of their id.
    const userId = `tcr-${++sequence}-${label}-${suffix}`;
    users.push(userId);
    const email = `${userId}@example.test`;
    await system.user.create({
      data: { id: userId, name: userId, email, emailVerified: true, labs },
    });
    const { spaceId } = await bootstrapUserSpace(system, { id: userId });
    return { userId, spaceId, actor: { userId, spaceId, email, isDeploymentOwner: false } };
  }

  async function rpc(actor: Actor, path: string, json: unknown = {}) {
    const { response } = await rpcHandler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json }),
      }),
      { prefix: "/rpc", context: { actor, sessionId: `session-${actor.userId}` } },
    );
    const body = (await response!.json()) as { json: Record<string, unknown> };
    return { status: response!.status, body: body.json };
  }

  async function pair(owner: Person): Promise<Pairing> {
    const { status, body } = await rpc(owner.actor, "textedCodes/createPairing");
    expect(status).toBe(200);
    const [prefix, relayId, key, serverKey, ...rest] = String(body.pairing).split(".");
    expect([prefix, rest]).toEqual(["tcr1", []]);
    return {
      relayId: relayId!,
      key: Buffer.from(key!, "base64url"),
      serverKey: Buffer.from(serverKey!, "base64url"),
    };
  }

  /** As the relay checks an answer: Ed25519 over the request's nonce and the body, pinned key. */
  function signedByServer(relay: Pairing, nonce: string, body: string, signature: string) {
    const publicKey = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), relay.serverKey]),
      format: "der",
      type: "spki",
    });
    const digest = createHash("sha256").update(body).digest("hex");
    return (
      /^[A-Za-z0-9_-]{86}$/.test(signature) &&
      verify(
        null,
        Buffer.from(`tcr1 res\n${nonce}\n${digest}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      )
    );
  }

  async function call(
    relay: Pairing,
    method: "GET" | "POST",
    target: string,
    body = "",
    options: {
      ts?: number;
      nonce?: string;
      sig?: string;
      relayId?: string;
      signal?: AbortSignal;
    } = {},
  ) {
    const ts = String(options.ts ?? Date.now());
    const nonce = options.nonce ?? randomBytes(16).toString("hex");
    const sig =
      options.sig ?? relayRequestSignature(relay.key, { method, target, ts, nonce, body });
    const response = await relayApp.request(target, {
      method,
      headers: {
        "x-tcr-relay": options.relayId ?? relay.relayId,
        "x-tcr-ts": ts,
        "x-tcr-nonce": nonce,
        "x-tcr-sig": sig,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const text = await response.text();
    const signature = response.headers.get("x-tcr-sig");
    if (response.status === 200) expect(signedByServer(relay, nonce, text, signature!)).toBe(true);
    else expect(signature).toBeNull();
    return {
      status: response.status,
      text,
      json: (response.headers.get("content-type")?.includes("json")
        ? JSON.parse(text)
        : {}) as Record<string, unknown>,
      nonce,
      sig,
      ts,
    };
  }

  /** The cards to read, answered at once (the relay names none it already has). */
  const armed = async (relay: Pairing) => {
    const response = await call(relay, "GET", `${ARMED}?known=new`);
    expect(response.status).toBe(200);
    return response.json as {
      relayId: string;
      userId: string;
      enabled: boolean;
      windows: Array<{ cardId: string; origin: string; since: string; until: string }>;
    };
  };

  // Eight digits, so the canary check below cannot match an id or a timestamp by chance.
  function code() {
    const value = String(10_000_000 + Math.floor(Math.random() * 90_000_000));
    codes.push(value);
    return value;
  }

  async function post(
    relay: Pairing,
    card: Card,
    overrides: Record<string, unknown> = {},
    options: { ts?: number } = {},
  ) {
    const body = {
      cardId: card.message.id,
      code: code(),
      messageTime: new Date().toISOString(),
      method: "generic",
      msgRef: randomBytes(32).toString("hex"),
      senderId: "FinchBank",
      ...overrides,
    };
    const response = await call(relay, "POST", CODES, JSON.stringify(body), options);
    expect(response.status).toBe(200);
    return { ...(response.json as { status: string; reason?: string }), body };
  }

  const ask = async (card: Card) => {
    const message = await system.message.findUniqueOrThrow({ where: { id: card.message.id } });
    return (message.blocks as MessageBlock[]).find((block) => block.kind === "ask") as Extract<
      MessageBlock,
      { kind: "ask" }
    >;
  };
  const offerSecret = (owner: Person, card: Card) =>
    system.secret.findFirst({
      where: { userId: owner.userId, spaceId: owner.spaceId, kind: runCodeOfferKind(card.run.id) },
    });
  const pairSender = (owner: Person, sender: string, site = SITE) =>
    system.textedCodeSender.create({ data: { userId: owner.userId, sender, site } });
  /** `card`'s run holds its bot's lease on the computer, taken at `takenAt`. */
  const keepComputer = async (card: Card, takenAt: Date) => {
    await system.computerExecutionLease.create({
      data: {
        computerId: card.computerId,
        botId: card.bot.id,
        runId: card.run.id,
        fence: 2,
        expiresAt: new Date(Date.now() + 9 * MINUTE),
      },
    });
    await system.run.update({
      where: { id: card.run.id },
      data: { computerUseStartedAt: takenAt },
    });
  };
  const share = async (owner: Person) => {
    const other = await person("member");
    const space = await system.space.findUniqueOrThrow({ where: { id: owner.spaceId } });
    await system.member.create({
      data: {
        id: randomUUID(),
        organizationId: space.organizationId,
        userId: other.userId,
        role: "guest",
        createdAt: new Date(),
      },
    });
    // Joining the organization adds the member to its default Space, which is the owner's here.
    expect(await spaceIsShared(system, owner.spaceId)).toBe(true);
  };

  it("pairs once behind a fresh sign-in, signs every answer and refuses the rest alike", async () => {
    const ada = await person("ada");
    confirmed = false;
    const refused = await rpc(ada.actor, "textedCodes/createPairing");
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("IDENTITY_CONFIRMATION_REQUIRED");
    confirmed = true;

    const relay = await pair(ada);
    expect(relay.relayId).toMatch(/^tcr_[A-Za-z0-9_-]+$/);
    expect(relay.key).toHaveLength(32);
    expect(pushes.at(-1)).toMatchObject({ title: "Texted codes set up" });
    expect(await armed(relay)).toEqual({
      relayId: relay.relayId,
      userId: ada.userId,
      enabled: true,
      windows: [],
    });
    const status = await rpc(ada.actor, "textedCodes/get");
    expect(status.body).toMatchObject({ paired: true });

    // A laptop's VM drifts after sleep: two minutes either way is still the relay.
    for (const drift of [-110_000, 110_000])
      expect((await call(relay, "GET", ARMED, "", { ts: Date.now() + drift })).status).toBe(200);
    const ok = await call(relay, "GET", ARMED);
    const denied = [
      await call(relay, "GET", ARMED, "", { sig: "0".repeat(64) }),
      await call(relay, "GET", ARMED, "", { ts: Date.now() - 121_000 }),
      await call(relay, "GET", ARMED, "", { ts: Date.now() + 121_000 }),
      // A replay of the request that was just answered.
      await call(relay, "GET", ARMED, "", { ts: Number(ok.ts), nonce: ok.nonce, sig: ok.sig }),
      await call(relay, "GET", ARMED, "", { relayId: "tcr_unknown" }),
      await call(relay, "POST", ARMED, ""),
      await call(relay, "GET", ARMED, "", { nonce: "not-hex" }),
    ];
    // The signature covers the method and path, so a GET signature does not open the POST route.
    const crossed = await call(relay, "POST", CODES, "{}", {
      sig: relayRequestSignature(relay.key, {
        method: "GET",
        target: ARMED,
        ts: ok.ts,
        nonce: "ab".repeat(16),
        body: "{}",
      }),
      nonce: "ab".repeat(16),
      ts: Number(ok.ts),
    });
    for (const response of [...denied, crossed]) {
      expect(response.status === 401 || response.status === 404).toBe(true);
      if (response.status === 401) expect(response.text).toBe('{"error":"unauthorized"}');
    }
    expect(denied.filter((response) => response.status === 401)).toHaveLength(6);

    // Pairing again replaces the key; disconnecting ends the new one.
    const replaced = await pair(ada);
    expect((await call(relay, "GET", ARMED)).status).toBe(401);
    expect((await call(replaced, "GET", ARMED)).status).toBe(200);
    expect((await rpc(ada.actor, "textedCodes/disconnect")).body).toMatchObject({ paired: false });
    expect((await call(replaced, "GET", ARMED)).status).toBe(401);
    const types = await system.securityEvent.findMany({
      where: { userId: ada.userId, type: { startsWith: "texted_code." } },
      select: { type: true },
    });
    expect(types.map((event) => event.type).sort()).toEqual([
      "texted_code.relay.disconnected",
      "texted_code.relay.paired",
      "texted_code.relay.paired",
    ]);
  });

  it("is a Labs feature: off, it neither pairs nor takes codes, and leaving it turns the relay off", async () => {
    const ada = await person("ada", []);
    const refused = await rpc(ada.actor, "textedCodes/createPairing");
    expect(refused.status).toBe(403);
    // Turned on in Labs: it pairs and takes codes.
    expect(
      (
        await rpc(ada.actor, "preferences/update", {
          labToggle: { feature: "texted_codes", enabled: true },
        })
      ).status,
    ).toBe(200);
    const relay = await pair(ada);
    const card = await codeCard(ada);
    expect(await post(relay, card)).toMatchObject({ status: "offered" });
    // Left in Labs: the relay is off, its held code is gone, and nothing more is taken.
    expect(
      (
        await rpc(ada.actor, "preferences/update", {
          labToggle: { feature: "texted_codes", enabled: false },
        })
      ).status,
    ).toBe(200);
    expect(await offerSecret(ada, card)).toBeNull();
    expect(await armed(relay)).toMatchObject({ enabled: false, windows: [] });
    expect(await post(relay, await codeCard(ada))).toMatchObject({
      status: "refused",
      reason: "disabled",
    });
    // Back on in Labs: the same relay takes codes again.
    await rpc(ada.actor, "preferences/update", {
      labToggle: { feature: "texted_codes", enabled: true },
    });
    expect(await armed(relay)).toMatchObject({ enabled: true });
  });

  it("holds the relay's ask until a code card opens, when it already has the current cards", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const first = await codeCard(ada);
    const current = await armed(relay);
    expect(current.windows.map((window) => window.cardId)).toEqual([first.message.id]);
    const known = `${ARMED}?known=${windowsDigest(current.windows)}`;
    // Held: it answers only once a new card is published, then with both cards.
    let settled = false;
    const held = call(relay, "GET", known).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    const second = await codeCard(ada);
    expect(settled).toBe(false);
    await deps.events.notifyCodeCard?.(ada.userId);
    const answered = await held;
    expect(answered.status).toBe(200);
    expect(
      (answered.json.windows as Array<{ cardId: string }>).map((w) => w.cardId).sort(),
    ).toEqual([first.message.id, second.message.id].sort());
    // Different from what the relay has: answered at once, without waiting for a card.
    const stale = await call(relay, "GET", `${ARMED}?known=${windowsDigest([])}`);
    expect((stale.json.windows as unknown[]).length).toBe(2);
  });

  it("answers a held ask with no cards once the relay is disconnected", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    const current = await armed(relay);
    expect(current.windows.map((window) => window.cardId)).toEqual([card.message.id]);
    const held = call(relay, "GET", `${ARMED}?known=${windowsDigest(current.windows)}`);
    await new Promise((resolve) => setImmediate(resolve));
    expect((await rpc(ada.actor, "textedCodes/disconnect")).body).toMatchObject({ paired: false });
    // Signed with the key it was asked with, but naming no card and no site.
    expect((await held).json).toMatchObject({ enabled: false, windows: [] });
  });

  it("records nothing for a request over the relay's limit", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    for (let request = 0; request < 30; request++) await armed(relay);
    const limited = await call(relay, "GET", `${ARMED}?known=new`);
    expect(limited.status).toBe(429);
    expect(await system.textedCodeNonce.count({ where: { relayId: relay.relayId } })).toBe(30);
  });

  it("clears a retired relay's nonces, and expired nonces of any relay", async () => {
    const ada = await person("ada");
    const first = await pair(ada);
    await armed(first);
    // Expired, from a relay that will never ask again to clear it.
    await system.textedCodeNonce.create({
      data: { relayId: `tcr_gone_${suffix}`, nonce: "0".repeat(32), expiresAt: new Date(0) },
    });
    const second = await pair(ada);
    expect(await system.textedCodeNonce.count({ where: { relayId: first.relayId } })).toBe(0);
    await armed(second);
    expect(await system.textedCodeNonce.count({ where: { relayId: `tcr_gone_${suffix}` } })).toBe(
      0,
    );
    expect((await rpc(ada.actor, "textedCodes/disconnect")).body).toMatchObject({ paired: false });
    expect(await system.textedCodeNonce.count({ where: { relayId: second.relayId } })).toBe(0);
  });

  it("deletes expired records hourly, with no relay sending anything", async () => {
    const ada = await person("ada");
    const card = await codeCard(ada);
    const ago = (ms: number) => new Date(Date.now() - ms);
    const use = (name: string, usedAt: Date) => ({
      msgRef: `${name}-${suffix}-${card.run.id}`,
      cardId: `${name}-${card.message.id}`,
      relayId: `tcr_quiet_${suffix}`,
      userId: ada.userId,
      usedAt,
    });
    await system.textedCodeUse.createMany({
      data: [use("old", ago(25 * 60 * MINUTE)), use("recent", ago(23 * 60 * MINUTE))],
    });
    await system.textedCodeNonce.create({
      data: { relayId: `tcr_quiet_${suffix}`, nonce: "1".repeat(32), expiresAt: ago(MINUTE) },
    });
    // The card's own login, typed half a minute ago, stays; one from over an hour ago goes.
    await system.runLoginFill.create({
      data: {
        runId: card.run.id,
        userId: ada.userId,
        spaceId: ada.spaceId,
        vaultCredentialId: card.fill!.vaultCredentialId,
        origin: ORIGIN,
        executionId: `exec-old-${card.run.id}`,
        filledAt: ago(61 * MINUTE),
      },
    });
    await system.runBrowserAct.create({
      data: {
        runId: card.run.id,
        userId: ada.userId,
        spaceId: ada.spaceId,
        executionId: `exec-old-${card.run.id}`,
        kinds: ["click"],
        at: ago(61 * MINUTE),
      },
    });
    // The sweep runs once at start; stopping waits for it.
    await startTextedCodeSweep(prisma)();
    const relayId = `tcr_quiet_${suffix}`;
    const executionId = `exec-old-${card.run.id}`;
    expect(
      (await system.textedCodeUse.findMany({ where: { relayId } })).map((row) => row.msgRef),
    ).toEqual([use("recent", new Date()).msgRef]);
    expect(await system.textedCodeNonce.count({ where: { relayId } })).toBe(0);
    expect(await system.runLoginFill.count({ where: { runId: card.run.id, executionId } })).toBe(0);
    expect(await system.runBrowserAct.count({ where: { runId: card.run.id, executionId } })).toBe(
      0,
    );
    expect(await system.runLoginFill.count({ where: { runId: card.run.id } })).toBe(1);
  });

  it("arms only the owner's own fresh cards", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const eligible = await codeCard(ada);
    const excluded = [
      await codeCard(ada, { fill: false }),
      // Only a login typed in full, every field of it, lets a code follow.
      await codeCard(ada, { complete: false }),
      await codeCard(ada, { consumed: true }),
      await codeCard(ada, { fillAgoMs: 6 * MINUTE }),
      await codeCard(ada, { fillAgoMs: -10_000 }),
      await codeCard(ada, { fillOrigin: "https://other.example.test" }),
      await codeCard(ada, { cardAgoMs: 11 * MINUTE }),
      await codeCard(ada, { trigger: "messaging" }),
      await codeCard(ada, { trigger: "webhook" }),
      await codeCard(ada, { trigger: "bot_message" }),
      // Runs the person did not start themselves wait for later.
      await codeCard(ada, { trigger: "routine" }),
      await codeCard(ada, { status: "running" }),
    ];
    const vaultGone = await codeCard(ada);
    await system.vaultCredential.delete({ where: { id: vaultGone.vault.id } });
    const offered = await codeCard(ada);
    await system.textedCodeUse.create({
      data: {
        msgRef: randomBytes(32).toString("hex"),
        cardId: offered.message.id,
        relayId: relay.relayId,
        userId: ada.userId,
      },
    });
    const bea = await person("bea");
    await pair(bea);
    const theirs = await codeCard(bea);

    const feed = await armed(relay);
    expect(feed.windows.map((window) => window.cardId)).toEqual([eligible.message.id]);
    const window = feed.windows.find((entry) => entry.cardId === eligible.message.id)!;
    expect(window).toEqual({
      cardId: eligible.message.id,
      origin: ORIGIN,
      since: eligible.fill!.filledAt.toISOString(),
      until: new Date(eligible.message.createdAt.getTime() + 10 * MINUTE).toISOString(),
    });
    for (const card of [...excluded, vaultGone, offered, theirs])
      expect(feed.windows.some((entry) => entry.cardId === card.message.id)).toBe(false);

    const locked = await codeCard(ada);
    expect((await armed(relay)).windows.map((entry) => entry.cardId)).toContain(locked.message.id);
    // Off in Labs: nothing is armed and the relay is told so.
    await system.user.update({ where: { id: ada.userId }, data: { labs: [] } });
    expect(await armed(relay)).toMatchObject({ enabled: false, windows: [] });
    expect(await post(relay, locked)).toMatchObject({ status: "refused", reason: "disabled" });

    // A shared Space never arms, even for its owner's own run.
    const cy = await person("cy");
    const cyRelay = await pair(cy);
    await codeCard(cy);
    expect((await armed(cyRelay)).windows).toHaveLength(1);
    await share(cy);
    expect((await armed(cyRelay)).windows).toEqual([]);
  });

  it("types a paired sender's code through the answer path and wakes the run", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    await pairSender(ada, "FINCHBANK");
    const card = await codeCard(ada);
    const result = await post(relay, card);
    expect(result).toMatchObject({ status: "filled" });

    const answered = await ask(card);
    expect(answered).toMatchObject({ status: "answered", answer: "" });
    // Where the code came from, and not who sent it: the block reaches everyone in the chat.
    expect(answered.filledFrom).toEqual({ source: "text" });
    expect(answered.codeOffer).toBeUndefined();
    const run = await system.run.findUniqueOrThrow({ where: { id: card.run.id } });
    expect(run.status).toBe("queued");
    expect(woken).toContain(card.run.id);
    const held = await system.secret.findFirstOrThrow({
      where: { userId: ada.userId, kind: runCodeKind(card.run.id) },
    });
    expect(JSON.parse(await secretStore.load(held.ciphertext, held.id))).toEqual({
      origin: ORIGIN,
      code: result.body.code,
    });
    expect(
      (await system.runLoginFill.findUniqueOrThrow({ where: { id: card.fill!.id } })).consumedAt,
    ).not.toBeNull();
    const filled = await system.securityEvent.findFirstOrThrow({
      where: { userId: ada.userId, type: "texted_code.filled" },
    });
    expect(filled.metadata).toEqual({
      runId: card.run.id,
      site: SITE,
      method: "generic",
      via: "relay",
    });

    // G6: a text is used once, whatever card it is sent for next.
    const next = await codeCard(ada);
    expect(await post(relay, next, { msgRef: result.body.msgRef })).toMatchObject({
      status: "refused",
      reason: "used",
    });
    // An answered card takes nothing more.
    expect(await post(relay, card)).toMatchObject({ status: "refused", reason: "not_waiting" });
  });

  it("types an origin-bound code only for the card's exact host", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const mismatch = await codeCard(ada);
    expect(
      await post(relay, mismatch, { method: "origin_bound", boundHost: "finch.example.test" }),
    ).toMatchObject({ status: "refused", reason: "host_mismatch" });
    expect(
      await post(relay, mismatch, {
        method: "origin_bound",
        boundHost: HOST,
        iframeHost: "pay.finch.example.test",
      }),
    ).toMatchObject({ status: "refused", reason: "host_mismatch" });
    expect(
      await post(relay, mismatch, { method: "origin_bound", boundHost: HOST, iframeHost: HOST }),
    ).toMatchObject({ status: "filled" });
    const event = await system.securityEvent.findFirstOrThrow({
      where: { userId: ada.userId, type: "texted_code.filled" },
    });
    expect(event.metadata).toMatchObject({ method: "origin_bound", via: "relay" });
  });

  it("offers an unpaired sender's code, and Use types it and pairs the sender", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    const result = await post(relay, card);
    expect(result).toMatchObject({ status: "offered" });
    const offered = await ask(card);
    expect(offered).toMatchObject({
      status: "pending",
      codeOffer: { sender: "FinchBank", site: SITE },
    });
    // Read on this server's clock: within the moment between writing the text and signing it.
    expect(
      Math.abs(Date.parse(offered.codeOffer!.receivedAt) - Date.parse(result.body.messageTime)),
    ).toBeLessThan(2_000);
    expect(await offerSecret(ada, card)).not.toBeNull();
    expect(pushes.at(-1)).toMatchObject({
      kind: "help",
      body: `Use texts from FinchBank for ${SITE}?`,
    });
    // G7: an offered card takes no other text, and it is no longer armed.
    expect(await post(relay, card)).toMatchObject({ status: "refused", reason: "delivered" });
    expect((await armed(relay)).windows).toEqual([]);
    // Only the run's own user may use it.
    const bea = await person("bea");
    const theirs = await rpc({ ...bea.actor, spaceId: ada.spaceId }, "textedCodes/answerOffer", {
      botId: card.bot.id,
      runId: card.run.id,
      messageId: card.message.id,
      use: true,
    });
    expect(theirs.status).not.toBe(200);

    const used = await rpc(ada.actor, "textedCodes/answerOffer", {
      botId: card.bot.id,
      runId: card.run.id,
      messageId: card.message.id,
      use: true,
    });
    expect(used.status).toBe(200);
    expect(await ask(card)).toMatchObject({ status: "answered" });
    expect((await ask(card)).filledFrom).toEqual({ source: "text" });
    expect((await ask(card)).codeOffer).toBeUndefined();
    expect(await offerSecret(ada, card)).toBeNull();
    expect(woken).toContain(card.run.id);
    expect((await rpc(ada.actor, "textedCodes/get")).body.senders).toEqual([
      expect.objectContaining({ sender: "FINCHBANK", site: SITE }),
    ]);

    // The pair now lets the next card fill on its own.
    const next = await codeCard(ada);
    expect(await post(relay, next)).toMatchObject({ status: "filled" });
    // G11: a paired sender never asks about another site.
    const elsewhere = await codeCard(ada, { origin: "https://forum.other.test" });
    expect(await post(relay, elsewhere)).toMatchObject({
      status: "refused",
      reason: "sender_paired_elsewhere",
    });
    const [remembered] = (await rpc(ada.actor, "textedCodes/get")).body.senders as Array<{
      id: string;
    }>;
    const removed = await rpc(ada.actor, "textedCodes/removeSender", { id: remembered!.id });
    expect(removed.body.senders).toEqual([]);
  });

  it("drops an offered code on Not now and leaves the card to the person", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    expect(await post(relay, card)).toMatchObject({ status: "offered" });
    const dropped = await rpc(ada.actor, "textedCodes/answerOffer", {
      botId: card.bot.id,
      runId: card.run.id,
      messageId: card.message.id,
      use: false,
    });
    expect(dropped.status).toBe(200);
    const pending = await ask(card);
    expect(pending.status).toBe("pending");
    expect(pending.codeOffer).toBeUndefined();
    expect(await offerSecret(ada, card)).toBeNull();
    expect(await post(relay, card)).toMatchObject({ status: "refused", reason: "delivered" });
    expect(
      (
        await rpc(ada.actor, "textedCodes/answerOffer", {
          botId: card.bot.id,
          runId: card.run.id,
          messageId: card.message.id,
          use: true,
        })
      ).status,
    ).toBe(409);
    expect((await system.run.findUniqueOrThrow({ where: { id: card.run.id } })).status).toBe(
      "waiting_input",
    );
  });

  it("drops an offer only with the card that shows it", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    expect(await post(relay, card)).toMatchObject({ status: "offered" });
    // Not now, sent for the card through another chat of the Space, changes nothing.
    const other = await codeCard(ada, { fill: false, cardAgoMs: 0 });
    const wrongThread = await rpc(ada.actor, "textedCodes/answerOffer", {
      botId: other.bot.id,
      runId: card.run.id,
      messageId: card.message.id,
      use: false,
    });
    expect(wrongThread.status).toBe(409);
    expect((await ask(card)).codeOffer).toBeDefined();
    expect(await offerSecret(ada, card)).not.toBeNull();
    // Once the card's offer is gone, cleaning up after its relay leaves the run's newer offer.
    await rpc(ada.actor, "textedCodes/answerOffer", {
      botId: card.bot.id,
      runId: card.run.id,
      messageId: card.message.id,
      use: false,
    });
    await system.secret.create({
      data: {
        id: randomUUID(),
        userId: ada.userId,
        spaceId: ada.spaceId,
        kind: runCodeOfferKind(card.run.id),
        ciphertext: "fixture",
      },
    });
    expect(await dropHeldCodes(deps, ada.userId, relay.relayId)).toBe(0);
    expect(await offerSecret(ada, card)).not.toBeNull();
  });

  it("checks the gates again when the person taps Use", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    expect(await post(relay, card)).toMatchObject({ status: "offered" });
    await share(ada);
    const used = await rpc(ada.actor, "textedCodes/answerOffer", {
      botId: card.bot.id,
      runId: card.run.id,
      messageId: card.message.id,
      use: true,
    });
    expect(used.status).toBe(409);
    expect(used.body.code).toBe("texted_code_gate");
    // No later tap could use it: the offer and its code go, and the card waits for the person.
    expect((await ask(card)).status).toBe("pending");
    expect((await ask(card)).codeOffer).toBeUndefined();
    expect(await offerSecret(ada, card)).toBeNull();

    // At the hourly cap the offer stays, for a tap once the hour has moved on.
    const cy = await person("cy");
    const cyRelay = await pair(cy);
    const capped = await codeCard(cy);
    expect(await post(cyRelay, capped)).toMatchObject({ status: "offered" });
    await system.textedCodeUse.createMany({
      data: Array.from({ length: 6 }, (_, i) => ({
        msgRef: randomBytes(32).toString("hex"),
        cardId: `capped-${i}-${cy.userId}`,
        relayId: cyRelay.relayId,
        userId: cy.userId,
        filledAt: new Date(),
      })),
    });
    const tapped = await rpc(cy.actor, "textedCodes/answerOffer", {
      botId: capped.bot.id,
      runId: capped.run.id,
      messageId: capped.message.id,
      use: true,
    });
    expect(tapped.body.code).toBe("texted_code_rate");
    expect((await ask(capped)).codeOffer).toBeDefined();
    expect(await offerSecret(cy, capped)).not.toBeNull();

    const bea = await person("bea");
    const beaRelay = await pair(bea);
    const stale = await codeCard(bea);
    expect(await post(beaRelay, stale)).toMatchObject({ status: "offered" });
    await system.message.update({
      where: { id: stale.message.id },
      data: { createdAt: new Date(Date.now() - 11 * MINUTE) },
    });
    expect(
      (
        await rpc(bea.actor, "textedCodes/answerOffer", {
          botId: stale.bot.id,
          runId: stale.run.id,
          messageId: stale.message.id,
          use: true,
        })
      ).status,
    ).toBe(409);
  });

  it("only offers a paired sender's code when another card is open, and needs a code", async () => {
    const bea = await person("bea");
    const beaRelay = await pair(bea);
    await pairSender(bea, "FINCHBANK");
    const first = await codeCard(bea);
    await codeCard(bea);
    expect((await armed(beaRelay)).windows).toHaveLength(2);
    expect(await post(beaRelay, first)).toMatchObject({ status: "offered" });
    expect(await post(beaRelay, await codeCard(bea), { code: undefined })).toMatchObject({
      status: "refused",
      reason: "invalid",
    });
  });

  it("counts only runs the person can be shown to have started", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    await pairSender(ada, "FINCHBANK");
    const bea = await person("bea");
    // A follow-up of the person's own message counts; one of a bot's message, another person's
    // message or a message that cannot be found does not.
    const followed = async (author: "own" | "bot" | "other" | "missing") => {
      const card = await codeCard(ada, { trigger: "follow_up" });
      if (author === "missing") {
        await system.run.update({
          where: { id: card.run.id },
          data: { sourceMessageId: null },
        });
        return card;
      }
      const source = await system.message.create({
        data: {
          threadId: card.thread.id,
          seq: 0,
          role: author === "bot" ? "bot" : "user",
          botId: card.bot.id,
          authorUserId: author === "own" ? ada.userId : author === "other" ? bea.userId : null,
          blocks: [{ kind: "text", text: "Sign in to the fixture bank." }],
        },
      });
      await system.run.update({ where: { id: card.run.id }, data: { sourceMessageId: source.id } });
      return card;
    };
    const own = await followed("own");
    for (const author of ["bot", "other", "missing"] as const)
      expect(await post(relay, await followed(author)), author).toMatchObject({
        status: "refused",
        reason: "trigger",
      });
    expect(await post(relay, own)).toMatchObject({ status: "filled" });

    // A routine's run waits for the person, whoever saved the routine.
    expect(await post(relay, await codeCard(ada, { trigger: "routine" }))).toMatchObject({
      status: "refused",
      reason: "trigger",
    });
    expect(await post(relay, await codeCard(ada, { trigger: "messaging" }))).toMatchObject({
      status: "refused",
      reason: "trigger",
    });

    // So does a run the person's message started in a group chat, even in a Space of their own.
    const grouped = await codeCard(ada);
    const group = await system.chatGroup.create({
      data: { spaceId: ada.spaceId, userId: ada.userId, name: "Crew" },
    });
    await system.thread.update({
      where: { id: grouped.thread.id },
      data: { botId: null, groupId: group.id },
    });
    expect(await post(relay, grouped)).toMatchObject({ status: "refused", reason: "trigger" });
  });

  it("reads texts from the moment the login was typed, before the call's own clicks", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    await pairSender(ada, "FINCHBANK");
    // The same call typed the login and pressed "Send SMS": the text came a second after the fill
    // began, though the row is written later, when the call ends.
    const card = await codeCard(ada, { fillAgoMs: 20_000 });
    const sent = new Date(card.fill!.filledAt.getTime() + 1_000);
    expect((await armed(relay)).windows[0]!.since).toBe(card.fill!.filledAt.toISOString());
    expect(await post(relay, card, { messageTime: sent.toISOString() })).toMatchObject({
      status: "filled",
    });
  });

  it("arms nothing, and types nothing alone, when a run floods its messages", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    await pairSender(ada, "FINCHBANK");
    const real = await codeCard(ada);
    const hijacked = await codeCard(ada);
    let seq = 10;
    const flood = (count: number, block: MessageBlock) =>
      system.message.createMany({
        data: Array.from({ length: count }, () => ({
          threadId: hijacked.thread.id,
          seq: seq++,
          role: "bot",
          botId: hijacked.bot.id,
          runId: hijacked.run.id,
          blocks: [block],
        })),
      });
    // Plain messages, however many, are never read, so the real card stays in the scan: both
    // count, and nothing is typed alone.
    await flood(250, { kind: "text", text: "Working on it." });
    expect((await armed(relay)).windows.map((window) => window.cardId).sort()).toEqual(
      [real.message.id, hijacked.message.id].sort(),
    );
    expect(await post(relay, hijacked)).toMatchObject({ status: "offered" });
    // More asks than the scan reads: no card is armed and none is typed alone.
    await flood(200, { kind: "ask", text: "Which account?", status: "answered", answer: "a" });
    expect((await armed(relay)).windows).toEqual([]);
    expect(await post(relay, real)).toMatchObject({ status: "offered" });
  });

  it("does not type a code from a sender removed while the code was on its way", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const sender = await pairSender(ada, "FINCHBANK");
    const card = await codeCard(ada);
    // The removal holds the relay row while the delivery, which already read the sender, waits.
    const removed = deferred();
    const commit = deferred();
    const removal = system.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM texted_code_relays WHERE "userId" = ${ada.userId} FOR UPDATE`;
        await tx.textedCodeSender.delete({ where: { id: sender.id } });
        removed.resolve();
        await commit.promise;
      },
      { timeout: 20_000 },
    );
    await removed.promise;
    const delivery = post(relay, card);
    await vi.waitFor(
      async () => {
        const [waiting] = await system.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'`;
        expect(waiting?.n).toBeGreaterThan(0);
      },
      { timeout: 10_000 },
    );
    commit.resolve();
    await removal;
    expect(await delivery).toMatchObject({ status: "offered" });
  });

  it("does not type an offer the person's earlier relay read", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    expect(await post(relay, card)).toMatchObject({ status: "offered" });
    // Paired again, before the old relay's held codes are cleared.
    await system.textedCodeRelay.delete({ where: { id: relay.relayId } });
    await system.textedCodeRelay.create({
      data: { id: `tcr_new_${ada.userId}`, userId: ada.userId, keySecretId: `key-${ada.userId}` },
    });
    const use = await rpc(ada.actor, "textedCodes/answerOffer", {
      botId: card.bot.id,
      runId: card.run.id,
      messageId: card.message.id,
      use: true,
    });
    expect(use.body.code).toBe("texted_code_gate");
    expect((await ask(card)).status).toBe("pending");
    expect(await system.textedCodeSender.count({ where: { userId: ada.userId } })).toBe(0);
  });

  it("reads a text's time on this server's clock, whatever the relay's says", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    await pairSender(ada, "FINCHBANK");
    for (const drift of [-100_000, 100_000]) {
      const card = await codeCard(ada, { fillAgoMs: 20_000 });
      // Sent five seconds after the login was typed, as the relay's own clock reads it.
      const sent = new Date(card.fill!.filledAt.getTime() + 5_000 + drift).toISOString();
      if (drift < 0)
        // Read as this server's time, it would come before the login was typed.
        expect(await post(relay, card, { messageTime: sent })).toMatchObject({
          status: "refused",
          reason: "stale",
        });
      expect(
        await post(relay, card, { messageTime: sent }, { ts: Date.now() + drift }),
        String(drift),
      ).toMatchObject({ status: "filled" });
    }
  });

  it("drops held codes when texted codes leave Labs or the relay is disconnected", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    expect(await post(relay, card)).toMatchObject({ status: "offered" });
    await rpc(ada.actor, "preferences/update", {
      labToggle: { feature: "texted_codes", enabled: false },
    });
    // Off: the held code and the card's offer are gone, and the card waits for the person.
    expect((await ask(card)).codeOffer).toBeUndefined();
    expect(await offerSecret(ada, card)).toBeNull();
    const use = await rpc(ada.actor, "textedCodes/answerOffer", {
      botId: card.bot.id,
      runId: card.run.id,
      messageId: card.message.id,
      use: true,
    });
    expect(use.status).toBe(409);
    expect(use.body.code).toBe("texted_code_not_waiting");

    // Disconnecting drops them too; and Use needs texted codes still on.
    await rpc(ada.actor, "preferences/update", {
      labToggle: { feature: "texted_codes", enabled: true },
    });
    const next = await codeCard(ada);
    expect(await post(relay, next)).toMatchObject({ status: "offered" });
    await system.user.update({ where: { id: ada.userId }, data: { labs: [] } });
    const off = await rpc(ada.actor, "textedCodes/answerOffer", {
      botId: next.bot.id,
      runId: next.run.id,
      messageId: next.message.id,
      use: true,
    });
    expect(off.status).toBe(409);
    expect(off.body.code).toBe("texted_code_disabled");
    await system.user.update({ where: { id: ada.userId }, data: { labs: ["texted_codes"] } });
    await rpc(ada.actor, "textedCodes/disconnect");
    expect((await ask(next)).codeOffer).toBeUndefined();
    expect(await offerSecret(ada, next)).toBeNull();
  });

  it("takes a code only for a card straight after the login (G13)", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const fill2 = ["fill_secret", "fill_secret"];
    const qualifying = {
      // The login, a "remember me" tick and the sign-in button in one call.
      rememberMe: { loginSteps: [...fill2, "click", "click"] },
      // The login and sign-in, a look at the page, then "Send me a code".
      sendCode: {
        loginSteps: [...fill2, "click"],
        between: [{ name: "browser_snapshot" }, { name: "browser_act", steps: ["click"] }],
      },
      // Two pages: the call that typed the password completes the login.
      twoPages: { loginSteps: ["fill_secret", "click"] },
      // Enter on its own (a typed line break), as models often submit: alone, then before a click.
      enter: { loginSteps: [...fill2, "enter"] },
      // Between the login's own fields: at most two presses.
      pressBetweenFields: { loginSteps: ["fill_secret", "click", "fill_secret", "click"] },
      // Sign in, then pick where the code goes and press "send code".
      codeChannel: {
        loginSteps: [...fill2, "click"],
        between: [{ name: "browser_act", steps: ["click", "click"] }],
      },
      // The person answered a login card earlier in the run: the runtime recorded that
      // request_secret again when the run resumed.
      loginCardEarlier: {
        before: [
          { name: "request_secret", id: "exec-login-card" },
          { name: "request_secret", id: "exec-login-card" },
        ],
      },
      // The login's own call recorded again as the run resumed: still one call.
      resumedLogin: { between: [{ name: "browser_act", id: "login" as const }] },
      enterThenClick: {
        loginSteps: [...fill2, "enter"],
        between: [{ name: "browser_act", steps: ["click"] }],
      },
    };
    const refused = {
      // The login's call also typed another saved login's secret.
      anotherLogin: {
        loginSteps: [...fill2, "fill_secret", "click"],
        loginFields: ["Field 1", "Field 2"],
      },
      // After the login, "Withdraw", then an amount typed in.
      typing: {
        between: [
          { name: "browser_act", steps: ["click"] },
          { name: "browser_act", steps: ["fill"] },
        ],
      },
      fourPresses: { between: [{ name: "browser_act", steps: ["click", "enter", "click"] }] },
      threePressesBetweenFields: {
        loginSteps: ["fill_secret", "click", "enter", "click", "fill_secret"],
      },
      typedBetweenFields: { loginSteps: ["fill_secret", "fill", "fill_secret"] },
      // Enter three times, and Enter with anything else ("500\n", " \n"), which is typing.
      fourEnters: { loginSteps: [...fill2, "enter", "enter", "enter", "enter"] },
      typedWithEnter: { loginSteps: [...fill2, "type"] },
      navigate: { between: [{ name: "browser_navigate" }] },
      shell: { between: [{ name: "shell" }] },
      otherSecret: { between: [{ name: "request_secret" }] },
      // A browser_act the page browser never recorded.
      unrecorded: { between: [{ name: "browser_act" }] },
      late: { fillAgoMs: 121_000 },
    };
    // One person per case: two open cards would never be typed alone anyway.
    for (const [name, options] of Object.entries(qualifying)) {
      const who = await person(name);
      const whoRelay = await pair(who);
      const card = await codeCard(who, options);
      expect(
        (await armed(whoRelay)).windows.map((window) => window.cardId),
        name,
      ).toEqual([card.message.id]);
      expect(await post(whoRelay, card), name).toMatchObject({ status: "offered" });
    }
    for (const [name, options] of Object.entries(refused)) {
      const card = await codeCard(ada, options);
      expect((await armed(relay)).windows, name).toEqual([]);
      // Never an offer: the card waits for the person to read the text.
      expect(await post(relay, card), name).toMatchObject({
        status: "refused",
        reason: "adjacency",
      });
      expect((await ask(card)).codeOffer, name).toBeUndefined();
    }
  }, 120_000);

  it("refuses when another run used the bot's computer between the login and the card", async () => {
    /** One tool call by another run of `botId`, by default while the card's login was on the page. */
    const otherRunCall = async (
      card: Card,
      botId: string,
      owner: Person,
      options: { at?: Date; status?: string; completedAt?: Date | null; act?: boolean } = {},
    ) => {
      const thread = await system.thread.findFirstOrThrow({ where: { botId } });
      const task = await system.task.create({
        data: {
          spaceId: owner.spaceId,
          userId: owner.userId,
          botId,
          threadId: thread.id,
          prompt: "Something else.",
          status: "running",
        },
      });
      const run = await system.run.create({
        data: {
          spaceId: owner.spaceId,
          userId: owner.userId,
          botId,
          threadId: thread.id,
          taskId: task.id,
          status: options.status ?? "running",
          trigger: "user",
          completedAt: options.completedAt ?? null,
        },
      });
      const at = options.at ?? new Date(card.message.createdAt.getTime() - 5_000);
      // An act on the page alone, or a tool call alone.
      if (options.act)
        return await system.runBrowserAct.create({
          data: {
            runId: run.id,
            userId: owner.userId,
            spaceId: owner.spaceId,
            executionId: `exec-other-${run.id}`,
            kinds: ["click"],
            computerId: card.computerId,
            at,
          },
        });
      await system.event.create({
        data: {
          spaceId: owner.spaceId,
          threadId: thread.id,
          botId,
          runId: run.id,
          seq: 90,
          type: "agent.tool.called",
          payload: { name: "browser_act", executionId: `exec-other-${run.id}` },
          createdAt: at,
        },
      });
    };
    // A second thread's run of the same bot clicks, or types, meanwhile.
    for (const label of ["clicks", "types"]) {
      const who = await person(label);
      const relay = await pair(who);
      const card = await codeCard(who);
      await otherRunCall(card, card.bot.id, who);
      expect(await post(relay, card), label).toMatchObject({
        status: "refused",
        reason: "computer_busy",
      });
    }
    // After the card, before the code: another run that is still going, or one that clicked and
    // finished since.
    for (const status of ["running", "completed"]) {
      const who = await person(`after-${status}`);
      const relay = await pair(who);
      const card = await codeCard(who);
      await otherRunCall(card, card.bot.id, who, { at: new Date(), status });
      expect(await post(relay, card), status).toMatchObject({
        status: "refused",
        reason: "computer_busy",
      });
    }
    // A bot that has moved to another computer since the login.
    const moved = await person("moved");
    const movedRelay = await pair(moved);
    const movedCard = await codeCard(moved);
    const other = await codeCard(moved, { fill: false, cardAgoMs: 0 });
    await system.bot.update({
      where: { id: movedCard.bot.id },
      data: { computerId: other.computerId },
    });
    await system.run.update({ where: { id: other.run.id }, data: { status: "completed" } });
    expect(await post(movedRelay, movedCard)).toMatchObject({
      status: "refused",
      reason: "adjacency",
    });
    // Another bot on the same team computer.
    const team = await person("team");
    const teamRelay = await pair(team);
    const card = await codeCard(team);
    const neighbour = await codeCard(team, {
      computerId: card.computerId,
      fill: false,
      cardAgoMs: 0,
    });
    await otherRunCall(card, neighbour.bot.id, team);
    expect(await post(teamRelay, card)).toMatchObject({
      status: "refused",
      reason: "computer_busy",
    });
    // A bot on another computer does not count.
    const apart = await person("apart");
    const apartRelay = await pair(apart);
    const mine = await codeCard(apart);
    const elsewhere = await codeCard(apart, { fill: false, cardAgoMs: 0 });
    await otherRunCall(mine, elsewhere.bot.id, apart);
    expect(await post(apartRelay, mine)).toMatchObject({ status: "offered" });
    // Just before the login's first call: a run of the same bot that had already finished by
    // then does not count, whether it called a tool or only acted on the page.
    for (const status of ["completed", "failed", "cancelled"])
      for (const act of [false, true]) {
        const label = `done-${status}${act ? "-act" : ""}`;
        const who = await person(label);
        const relay = await pair(who);
        const card = await codeCard(who);
        const login = card.fill!.filledAt.getTime();
        await otherRunCall(card, card.bot.id, who, {
          at: new Date(login - 3_000),
          status,
          completedAt: new Date(login - 2_000),
          act,
        });
        expect(await post(relay, card), label).toMatchObject({ status: "offered" });
      }
    const cases = [
      // Still running 2 s before the login, and finished during it.
      { label: "finished-during", at: -2_000, completedAt: 5_000 as number | null },
      // Finished before the login, yet recorded a call after it.
      { label: "call-after-finish", at: 5_000, completedAt: -5_000 as number | null },
      // Recorded as finished with no time it finished.
      { label: "finished-untimed", at: -2_000, completedAt: null },
    ];
    for (const { label, at, completedAt } of cases)
      for (const act of [false, true]) {
        const who = await person(`${label}${act ? "-act" : ""}`);
        const relay = await pair(who);
        const card = await codeCard(who);
        const login = card.fill!.filledAt.getTime();
        await otherRunCall(card, card.bot.id, who, {
          at: new Date(login + at),
          status: "completed",
          completedAt: completedAt === null ? null : new Date(login + completedAt),
          act,
        });
        expect(await post(relay, card), label).toMatchObject({
          status: "refused",
          reason: "computer_busy",
        });
      }
  });

  it("counts another bot that took the team computer during the sign-in and has moved off it", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    // A bot on a computer of its own now, whose expired lease on the card's computer stays.
    const moved = await codeCard(ada, { fill: false, cardAgoMs: 0 });
    const lease = await system.computerExecutionLease.create({
      data: {
        computerId: card.computerId,
        botId: moved.bot.id,
        runId: moved.run.id,
        expiresAt: new Date(0),
        updatedAt: new Date(card.fill!.filledAt.getTime() - 30 * MINUTE),
      },
    });
    // Last on it long before the login: it does not count.
    expect(await post(relay, card)).toMatchObject({ status: "offered" });
    // It took the computer again after the login, and gave it up.
    const later = await codeCard(ada);
    await system.computerExecutionLease.update({
      where: { id: lease.id },
      data: { computerId: later.computerId, updatedAt: new Date() },
    });
    expect(await post(relay, later)).toMatchObject({
      status: "refused",
      reason: "computer_busy",
    });
  });

  it("judges a private chat's run on its member's own computer for the bot", async () => {
    /** A card whose run signed in on its member's own computer, while another bot works on the bot's. */
    const privateCard = async (owner: Person) => {
      const card = await codeCard(owner);
      await codeCard(owner, {
        computerId: card.computerId,
        fill: false,
        cardAgoMs: 0,
        status: "running",
      });
      const own = await system.computer.create({
        data: {
          spaceId: owner.spaceId,
          userId: owner.userId,
          scopeKey: memberComputerScopeKey(card.bot.id, owner.userId),
          homeKey: `tcr-${randomUUID()}`,
          kind: "docker",
          scope: "member",
        },
      });
      // As the recorder writes it: the computer the calls ran on.
      const where = { runId: card.run.id };
      await system.runLoginFill.updateMany({ where, data: { computerId: own.id } });
      await system.runBrowserAct.updateMany({ where, data: { computerId: own.id } });
      return card;
    };
    const ada = await person("ada");
    const relay = await pair(ada);
    expect(await post(relay, await privateCard(ada))).toMatchObject({ status: "offered" });
    // Another run of the same bot, working now, may be on that computer.
    const bea = await person("bea");
    const beaRelay = await pair(bea);
    const card = await privateCard(bea);
    const other = await codeCard(bea, { fill: false, cardAgoMs: 0 });
    await system.run.update({
      where: { id: other.run.id },
      data: { botId: card.bot.id, status: "running" },
    });
    expect(await post(beaRelay, card)).toMatchObject({
      status: "refused",
      reason: "computer_busy",
    });
  });

  it("says on the card when another run keeps the computer busy", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    // Another run of the same bot, on the same computer, still working.
    const stuck = await codeCard(ada, {
      computerId: card.computerId,
      fill: false,
      cardAgoMs: 0,
      status: "running",
    });
    // Its own calls were made long before this login.
    await system.event.updateMany({
      where: { runId: stuck.run.id },
      data: { createdAt: new Date(Date.now() - 60 * MINUTE) },
    });
    await system.runBrowserAct.updateMany({
      where: { runId: stuck.run.id },
      data: { at: new Date(Date.now() - 60 * MINUTE) },
    });
    expect((await armed(relay)).windows).toEqual([]);
    // It stops to wait on a card of its own: the next poll arms the card.
    await system.run.update({ where: { id: stuck.run.id }, data: { status: "waiting_input" } });
    expect((await armed(relay)).windows.map((window) => window.cardId)).toEqual([card.message.id]);

    // A leased run, in flight, keeps it busy too.
    const bea = await person("bea");
    const beaRelay = await pair(bea);
    const leased = await codeCard(bea);
    const sibling = await codeCard(bea, {
      computerId: leased.computerId,
      fill: false,
      cardAgoMs: 0,
    });
    await system.run.update({ where: { id: sibling.run.id }, data: { status: "leased" } });
    expect(await post(beaRelay, leased)).toMatchObject({
      status: "refused",
      reason: "computer_busy",
    });
  });

  it("lets an earlier run in the same thread, only waiting on its card, leave the computer free", async () => {
    /** An earlier turn of the card's chat, still waiting on a card the person never answered. */
    const earlierRun = async (card: Card, owner: Person) => {
      const task = await system.task.create({
        data: {
          spaceId: owner.spaceId,
          userId: owner.userId,
          botId: card.bot.id,
          threadId: card.thread.id,
          prompt: "Something earlier.",
          status: "running",
        },
      });
      return await system.run.create({
        data: {
          spaceId: owner.spaceId,
          userId: owner.userId,
          botId: card.bot.id,
          threadId: card.thread.id,
          taskId: task.id,
          status: "waiting_input",
          trigger: "user",
        },
      });
    };
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    await earlierRun(card, ada);
    expect((await armed(relay)).windows.map((window) => window.cardId)).toEqual([card.message.id]);
    expect(await post(relay, card)).toMatchObject({ status: "offered" });

    // Answered meanwhile, it resumes and uses the computer before the code arrives: busy, even
    // once it is back waiting on a new card.
    const bea = await person("bea");
    const beaRelay = await pair(bea);
    const resumed = await codeCard(bea);
    const run = await earlierRun(resumed, bea);
    await system.event.create({
      data: {
        spaceId: bea.spaceId,
        threadId: resumed.thread.id,
        botId: resumed.bot.id,
        runId: run.id,
        seq: 90,
        type: "agent.tool.called",
        payload: { name: "browser_act", executionId: `exec-earlier-${run.id}` },
      },
    });
    expect(await post(beaRelay, resumed)).toMatchObject({
      status: "refused",
      reason: "computer_busy",
    });
  });

  it("keeps the bot's computer while a code card waits, and gives it back when the run ends", async () => {
    /** A run of `card`'s bot that has the computer, paused on a new code card the real way. */
    const pauseOnCodeCard = async (card: Card, label: string) => {
      const lease = await system.computerExecutionLease.upsert({
        where: { computerId_botId: { computerId: card.computerId, botId: card.bot.id } },
        create: {
          computerId: card.computerId,
          botId: card.bot.id,
          runId: card.run.id,
          fence: 3,
          expiresAt: new Date(Date.now() + 5 * MINUTE),
        },
        update: {},
      });
      await system.run.update({
        where: { id: card.run.id },
        data: { status: "running", leaseOwner: `worker-${label}`, leaseFence: 1 },
      });
      const attempt = await system.attempt.create({
        data: { runId: card.run.id, fence: 1, status: "running" },
      });
      const paused = await runAsSystem("test pause", () =>
        pauseRunForInput(prisma, {
          // As request_secret pauses for a code card.
          onPaused: (tx) => holdComputerForCodeCard(tx, card.run, ORIGIN),
          spaceId: card.run.spaceId,
          threadId: card.thread.id,
          botId: card.bot.id,
          runId: card.run.id,
          attemptId: attempt.id,
          leaseOwner: `worker-${label}`,
          leaseFence: 1,
          blocks: [
            {
              kind: "ask",
              text: "Code for login.finch.example.test",
              input: "secret",
              purpose: "otp",
              oneTimeCode: { origin: ORIGIN },
              status: "pending",
            },
          ],
        }),
      );
      expect(paused, label).toBeTruthy();
      return () =>
        system.computerExecutionLease.findUniqueOrThrow({
          where: { computerId_botId: { computerId: lease.computerId, botId: lease.botId } },
        });
    };
    const ada = await person("ada");
    await pair(ada);
    const held = await pauseOnCodeCard(await codeCard(ada), "relay-on");
    const kept = await held();
    expect(kept.expiresAt.getTime()).toBeGreaterThan(Date.now() + 9 * MINUTE);
    expect(kept.fence).toBe(4);
    // Stopped from the chat: the computer is free again.
    expect((await rpc(ada.actor, "threads/stop", { botId: kept.botId })).status).toBe(200);
    expect((await held()).expiresAt.getTime()).toBeLessThan(Date.now());

    // Without a relay on, the card gives the computer up as upstream does.
    const bea = await person("bea");
    const freed = await pauseOnCodeCard(await codeCard(bea), "relay-off");
    expect((await freed()).expiresAt.getTime()).toBeLessThan(Date.now());
    // Nor with a relay paired while texted codes are off in Labs.
    const eve = await person("eve");
    await pair(eve);
    await system.user.update({ where: { id: eve.userId }, data: { labs: [] } });
    const labsOff = await pauseOnCodeCard(await codeCard(eve), "labs off");
    expect((await labsOff()).expiresAt.getTime()).toBeLessThan(Date.now());

    // Nor does a card the relay may not fill keep it, so the bot's other runs are not held up.
    const cy = await person("cy");
    await pair(cy);
    const unheld = await pauseOnCodeCard(await codeCard(cy, { trigger: "routine" }), "routine");
    expect((await unheld()).expiresAt.getTime()).toBeLessThan(Date.now());
    const dee = await person("dee");
    await pair(dee);
    await share(dee);
    const shared = await pauseOnCodeCard(await codeCard(dee), "shared space");
    expect((await shared()).expiresAt.getTime()).toBeLessThan(Date.now());
  });

  it("lets the bot's other runs wait for the computer a code card keeps, without pausing the code", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    // The card's run keeps the computer (holdComputerForCodeCard), taken before the login.
    await keepComputer(card, new Date(Date.now() - 10 * MINUTE));
    // An earlier turn of the same chat, answered meanwhile, runs and records a call that waits for
    // the computer.
    const task = await system.task.create({
      data: {
        spaceId: ada.spaceId,
        userId: ada.userId,
        botId: card.bot.id,
        threadId: card.thread.id,
        prompt: "Something earlier.",
        status: "running",
      },
    });
    const earlier = await system.run.create({
      data: {
        spaceId: ada.spaceId,
        userId: ada.userId,
        botId: card.bot.id,
        threadId: card.thread.id,
        taskId: task.id,
        status: "running",
        trigger: "user",
      },
    });
    await system.event.create({
      data: {
        spaceId: ada.spaceId,
        threadId: card.thread.id,
        botId: card.bot.id,
        runId: earlier.id,
        seq: 90,
        type: "agent.tool.called",
        payload: { name: "browser_act", executionId: `exec-earlier-${earlier.id}` },
      },
    });
    expect((await armed(relay)).windows.map((window) => window.cardId)).toEqual([card.message.id]);
    expect(await post(relay, card)).toMatchObject({ status: "offered" });
  });

  it("does not trust a computer the card's run gave up and took back after the login", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    const login = await system.runLoginFill.findFirstOrThrow({ where: { runId: card.run.id } });
    // The run holds the computer now, but took it back after the login was typed.
    await keepComputer(card, new Date(login.filledAt.getTime() + 2_000));
    // Meanwhile another run of the same bot used the computer, with no page step, and finished.
    const task = await system.task.create({
      data: {
        spaceId: ada.spaceId,
        userId: ada.userId,
        botId: card.bot.id,
        threadId: card.thread.id,
        prompt: "Something else.",
        status: "completed",
      },
    });
    const run = await system.run.create({
      data: {
        spaceId: ada.spaceId,
        userId: ada.userId,
        botId: card.bot.id,
        threadId: card.thread.id,
        taskId: task.id,
        status: "completed",
        trigger: "user",
        completedAt: new Date(login.filledAt.getTime() + 1_500),
      },
    });
    await system.event.create({
      data: {
        spaceId: ada.spaceId,
        threadId: card.thread.id,
        botId: card.bot.id,
        runId: run.id,
        seq: 91,
        type: "agent.tool.called",
        payload: { name: "computer_observe", executionId: `exec-observe-${run.id}` },
        createdAt: new Date(login.filledAt.getTime() + 1_000),
      },
    });
    expect(await post(relay, card)).toMatchObject({ status: "refused", reason: "computer_busy" });
  });

  it("arms no card when the bot did more than sign in, or signed in on another site", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    // Typing between the login and the card: the bot did more than sign in.
    const card = await codeCard(ada, { between: [{ name: "browser_act", steps: ["fill"] }] });
    // A card whose saved login was typed on another site has no login to follow.
    const elsewhere = await codeCard(ada, { fillOrigin: "https://login.other.example.test" });
    expect((await armed(relay)).windows).toEqual([]);
    expect(await post(relay, card)).toMatchObject({ status: "refused", reason: "adjacency" });
    expect(await post(relay, elsewhere)).toMatchObject({ status: "refused", reason: "no_fill" });
  });

  it("checks the steps between the pages of a login typed over several calls", async () => {
    const page = (steps: string[]) => ({ name: "browser_act", steps, partial: true });
    const qualifying = {
      twoPages: { before: [page(["fill_secret", "click"])], loginSteps: ["fill_secret", "click"] },
      enterAndLook: {
        before: [page(["fill_secret", "enter"]), { name: "browser_snapshot" }],
        loginSteps: ["fill_secret", "click"],
      },
    };
    const refused = {
      navigated: {
        before: [page(["fill_secret"]), { name: "browser_navigate" }],
        loginSteps: ["fill_secret", "click"],
      },
      typed: {
        before: [page(["fill_secret"]), { name: "browser_act", steps: ["fill"] }],
        loginSteps: ["fill_secret", "click"],
      },
      threePresses: {
        before: [
          page(["fill_secret", "click"]),
          { name: "browser_act", steps: ["click", "enter"] },
        ],
        loginSteps: ["fill_secret", "click"],
      },
      // The same call recorded twice cannot be told apart.
      repeated: { between: [{ name: "browser_snapshot", id: "login" as const }] },
    };
    for (const [name, options] of Object.entries(qualifying)) {
      const who = await person(name);
      const relay = await pair(who);
      expect(await post(relay, await codeCard(who, options)), name).toMatchObject({
        status: "offered",
      });
    }
    for (const [name, options] of Object.entries(refused)) {
      const who = await person(name);
      const relay = await pair(who);
      expect(await post(relay, await codeCard(who, options)), name).toMatchObject({
        status: "refused",
        reason: "adjacency",
      });
    }
  });

  it("drops the codes an earlier relay held when the person pairs again", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const card = await codeCard(ada);
    expect(await post(relay, card)).toMatchObject({ status: "offered" });
    await pair(ada);
    expect((await ask(card)).codeOffer).toBeUndefined();
    expect(await offerSecret(ada, card)).toBeNull();
  });

  it("refuses codes outside the gates", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    await pairSender(ada, "FINCHBANK");
    const card = await codeCard(ada);
    // G1/G5: the text must come after the fill and not from the future.
    expect(
      await post(relay, card, {
        messageTime: new Date(card.fill!.filledAt.getTime() - 1_000).toISOString(),
      }),
    ).toMatchObject({ status: "refused", reason: "stale" });
    expect(
      await post(relay, card, { messageTime: new Date(Date.now() + MINUTE).toISOString() }),
    ).toMatchObject({ status: "refused", reason: "stale" });
    // A person's number is never a sender, and a malformed post is refused.
    expect(await post(relay, card, { senderId: "+15555550101" })).toMatchObject({
      status: "refused",
      reason: "invalid",
    });
    expect(await post(relay, card, { code: "12" })).toMatchObject({
      status: "refused",
      reason: "invalid",
    });
    // G2: someone else's card is no card at all.
    const bea = await person("bea");
    const theirs = await codeCard(bea);
    expect(await post(relay, theirs)).toMatchObject({ status: "refused", reason: "no_card" });
    // G3, G1, G5.
    expect(await post(relay, await codeCard(ada, { trigger: "messaging" }))).toMatchObject({
      status: "refused",
      reason: "trigger",
    });
    expect(await post(relay, await codeCard(ada, { fill: false }))).toMatchObject({
      status: "refused",
      reason: "no_fill",
    });
    expect(await post(relay, await codeCard(ada, { cardAgoMs: 11 * MINUTE }))).toMatchObject({
      status: "refused",
      reason: "stale",
    });
    // G9: six codes an hour.
    for (let i = 0; i < 6; i++)
      await system.textedCodeUse.create({
        data: {
          msgRef: randomBytes(32).toString("hex"),
          cardId: `filled-${i}-${ada.userId}`,
          relayId: relay.relayId,
          userId: ada.userId,
          filledAt: new Date(Date.now() - 30 * MINUTE),
        },
      });
    expect(await post(relay, card)).toMatchObject({ status: "refused", reason: "rate" });
    const cy = await person("cy");
    const cyRelay = await pair(cy);
    await share(cy);
    expect(await post(cyRelay, await codeCard(cy))).toMatchObject({
      status: "refused",
      reason: "shared_space",
    });
  });

  it("drops a held code and its offer however the card is resolved", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    const typed = await codeCard(ada);
    const dismissed = await codeCard(ada);
    const ended = await codeCard(ada);
    const stopped = await codeCard(ada);
    for (const card of [typed, dismissed, ended, stopped]) {
      expect(await post(relay, card)).toMatchObject({ status: "offered" });
      expect((await ask(card)).codeOffer).toMatchObject({ sender: "FinchBank" });
    }

    const answer = await rpc(ada.actor, "threads/answer", {
      botId: typed.bot.id,
      runId: typed.run.id,
      messageId: typed.message.id,
      answer: "246810",
    });
    expect(answer.status).toBe(200);
    const typedAsk = await ask(typed);
    expect(typedAsk.status).toBe("answered");
    expect(typedAsk.codeOffer).toBeUndefined();
    expect(typedAsk.filledFrom).toBeUndefined();
    expect(await offerSecret(ada, typed)).toBeNull();

    const dismiss = await rpc(ada.actor, "threads/answer", {
      botId: dismissed.bot.id,
      runId: dismissed.run.id,
      messageId: dismissed.message.id,
      answer: "",
      dismiss: true,
    });
    expect(dismiss.status).toBe(200);
    expect((await ask(dismissed)).codeOffer).toBeUndefined();
    expect(await offerSecret(ada, dismissed)).toBeNull();

    // The run ends: the offer (its sender and site) leaves the card with the held code.
    await runAsSystem("test run end", () =>
      prisma.$transaction((tx) =>
        deleteRunSecretsInTransaction(tx, [
          { id: ended.run.id, userId: ada.userId, spaceId: ada.spaceId },
        ]),
      ),
    );
    // The card is no longer shown as answerable, and a Use tap finds no code to type.
    const useHeld = (card: Card) =>
      rpc(ada.actor, "textedCodes/answerOffer", {
        botId: card.bot.id,
        runId: card.run.id,
        messageId: card.message.id,
        use: true,
      });
    expect(await offerSecret(ada, ended)).toBeNull();
    expect((await useHeld(ended)).status).toBe(409);
    // Stopped from the chat, through the app's own path.
    expect((await rpc(ada.actor, "threads/stop", { botId: stopped.bot.id })).status).toBe(200);
    expect((await system.run.findUniqueOrThrow({ where: { id: stopped.run.id } })).status).toBe(
      "cancelled",
    );
    expect(await offerSecret(ada, stopped)).toBeNull();
    expect((await useHeld(stopped)).status).toBe(409);

    // Disconnecting the relay drops every offer it held.
    const bea = await person("bea");
    const beaRelay = await pair(bea);
    const revoked = await codeCard(bea);
    expect(await post(beaRelay, revoked)).toMatchObject({ status: "offered" });
    await rpc(bea.actor, "textedCodes/disconnect");
    expect((await ask(revoked)).codeOffer).toBeUndefined();
    expect(await offerSecret(bea, revoked)).toBeNull();
  });

  it("drops the person's login records in every Space, from whichever Space they are in", async () => {
    const ada = await person("ada");
    const home = await system.space.findUniqueOrThrow({ where: { id: ada.spaceId } });
    const other = await system.space.create({
      data: { id: randomUUID(), organizationId: home.organizationId, name: "Side" },
    });
    await system.spaceMember.create({
      data: {
        id: randomUUID(),
        spaceId: other.id,
        organizationId: home.organizationId,
        userId: ada.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    const elsewhere = { ...ada.actor, spaceId: other.id };
    const records = async () =>
      (await system.runLoginFill.count({ where: { userId: ada.userId } })) +
      (await system.runBrowserAct.count({ where: { userId: ada.userId } }));

    await pair(ada);
    await codeCard(ada);
    expect(await records()).toBeGreaterThan(0);
    await rpc(elsewhere, "textedCodes/disconnect");
    expect(await records()).toBe(0);

    await pair(ada);
    await codeCard(ada);
    expect(await records()).toBeGreaterThan(0);
    await rpc(elsewhere, "preferences/update", {
      labToggle: { feature: "texted_codes", enabled: false },
    });
    expect(await records()).toBe(0);
  });

  it("starts over after a disconnect: no remembered senders, nothing in Settings", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    await pairSender(ada, "FINCHBANK");
    expect(await post(relay, await codeCard(ada))).toMatchObject({ status: "filled" });
    const before = (await rpc(ada.actor, "textedCodes/get")).body;
    expect(before).toMatchObject({ paired: true });
    expect(before.senders).toHaveLength(1);

    // Pairing again (a replacement) keeps the senders the person chose.
    await pair(ada);
    expect((await rpc(ada.actor, "textedCodes/get")).body).toMatchObject({
      senders: [{ sender: "FINCHBANK" }],
    });

    expect((await rpc(ada.actor, "textedCodes/disconnect")).body).toEqual({
      paired: false,
      senders: [],
    });
    expect(await system.textedCodeSender.count({ where: { userId: ada.userId } })).toBe(0);
    expect(
      await system.secret.count({
        where: { userId: ada.userId, kind: TEXTED_CODE_RELAY_KEY_KIND },
      }),
    ).toBe(0);
    await pair(ada);
    expect((await rpc(ada.actor, "textedCodes/get")).body).toMatchObject({
      paired: true,
      senders: [],
    });
  });

  it("removes a deleted account's code records with it", async () => {
    const ada = await person("ada");
    const relay = await pair(ada);
    await pairSender(ada, "FINCHBANK");
    expect(await post(relay, await codeCard(ada))).toMatchObject({ status: "filled" });
    await system.organization.deleteMany({ where: { members: { some: { userId: ada.userId } } } });
    await system.user.delete({ where: { id: ada.userId } });
    expect(await system.textedCodeUse.count({ where: { userId: ada.userId } })).toBe(0);
  });

  it("keeps each person's relay rows to themselves", async () => {
    const ada = await person("ada");
    await pair(ada);
    await pairSender(ada, "FINCHBANK");
    const card = await codeCard(ada);
    const bea = await person("bea");
    const readAs = <T>(who: Person, read: () => Promise<T>) => runAsTenant(who.actor, read);
    const own = (who: Person) =>
      readAs(who, async () => ({
        relays: await prisma.textedCodeRelay.count({ where: { userId: ada.userId } }),
        pairs: await prisma.textedCodeSender.count({ where: { userId: ada.userId } }),
        fills: await prisma.runLoginFill.count({ where: { runId: card.run.id } }),
        acts: await prisma.runBrowserAct.count({ where: { runId: card.run.id } }),
      }));
    expect(await own(ada)).toEqual({ relays: 1, pairs: 1, fills: 1, acts: 1 });
    expect(await own(bea)).toEqual({ relays: 0, pairs: 0, fills: 0, acts: 0 });
    await expect(
      readAs(bea, () =>
        prisma.textedCodeSender.create({
          data: { userId: ada.userId, sender: "FINCHBANK", site: "other.example.test" },
        }),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("never writes a code to an event, audit row, push, alert or log", async () => {
    expect(codes.length).toBeGreaterThan(10);
    expect(sink.events.some((event) => event.message === "security.event")).toBe(true);
    const threads = await system.thread.findMany({
      where: { userId: { in: users } },
      select: { id: true },
    });
    const threadIds = threads.map((thread) => thread.id);
    const written = JSON.stringify([
      await system.securityEvent.findMany({ where: { userId: { in: users } } }),
      await system.auditEvent.findMany({ where: { actorId: { in: users } } }),
      await system.event.findMany({ where: { threadId: { in: threadIds } } }),
      await system.message.findMany({ where: { threadId: { in: threadIds } } }),
      pushes,
      alerts,
      sink.events,
    ]);
    expect(written).toContain("texted_code.filled");
    for (const value of codes)
      expect(written).not.toMatch(new RegExp(`(?<![0-9A-Za-z])${value}(?![0-9A-Za-z])`));
  });
});
