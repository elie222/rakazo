import type { AdapterContext, BrowserProvider, ComputerRef } from "@rakazo/adapter-kit";
import type { ExternalLoginReference } from "@rakazo/contracts";
import {
  BUILTIN_TOOL_NAMES,
  encodeExternalLoginReference,
  encodeLoginSecret,
} from "@rakazo/contracts";
import { createStreamingRedactor, isOwnerStartedRun } from "@rakazo/core";
import type * as DbModule from "@rakazo/db";
import { runLoginKind } from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as RunContextModule from "../runs/assembly/run-context.js";
import type * as RunEffectsModule from "../runs/lifecycle/run-effects.js";
import type * as RunLifecycleModule from "../runs/lifecycle/run-lifecycle.js";
import { gateToolCall } from "../runs/tools/run-tool-gate.js";
import type { ToolRequest } from "../runs/tools/run-tool-request.js";
import { prepareToolRequest } from "../runs/tools/run-tool-request.js";
import { BUILTIN_AGENT_TOOL_NAMES } from "../runs/tools/run-tool-selection.js";
import { pageBrowserTool } from "../runs/tools/run-tools-computer.js";
import {
  encodeRunLogin,
  listBotSecrets,
  listVaultItems,
  loadLoginPasswordRedactions,
  resolveLoginFill,
  revealBotSecret,
  storeBotSecret,
} from "../secrets/bot-secrets.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { saveAttestation, saveConnection } from "./credential-provider-store.js";
import {
  CODE_CAPABLE_TOOLS,
  NOT_CODE_CAPABLE_TOOLS,
  parseProviderCatalog,
  providerCodeFor,
  providerFillFor,
  strictLoginBotAttested,
  toolsHash,
} from "./external-login-use.js";
import type { ProviderBehavior } from "./external-login-use.test-support.js";
import { fakeCredentialProvider, providerDatabase } from "./external-login-use.test-support.js";
import { NO_AUTHENTICATOR_KEY, PROVIDER_FILL_FAILED } from "./external-login-value.js";

// The gate's own storage and pause are stubbed: the approval card and the gate's decision are real.
const PAUSED = { paused: "approval card shown" };
const effects = vi.hoisted(() => ({
  next: undefined as undefined | { duplicate: boolean; effect: Record<string, unknown> },
}));
vi.mock("../runs/lifecycle/run-effects.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RunEffectsModule>()),
  recordEffect: async (
    _deps: unknown,
    _run: unknown,
    kind: string,
    key: string,
    request: unknown,
  ) =>
    effects.next ?? {
      duplicate: false,
      effect: { id: "effect-1", kind, idempotencyKey: key, status: "intended", request },
    },
  claimEffect: async () => true,
}));
// Audit rows go to the organization's audit log, which has no store here.
const audit = vi.hoisted(() => ({ record: vi.fn(async (_event: unknown) => undefined) }));
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  recordAuditEvent: audit.record,
}));
vi.mock("../runs/lifecycle/run-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RunLifecycleModule>()),
  renewRunLease: async () => false,
}));
vi.mock("../runs/assembly/run-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RunContextModule>()),
  pauseForApproval: () => PAUSED,
  nextMutatingEffectOccurrence: () => 0,
  isRunTainted: async (ctx: { state: { tainted?: boolean } }) => Boolean(ctx.state.tainted),
}));

const CANARY = "CANARY-unit-q7Zp2x+/=";
const CODE = "719305";
const USERNAME = "ronen.lab";
const SITE = "https://tavor.example.test";
const ITEM = "bxatl15s3iofy90u07pklaqyun";
const KEY = Buffer.alloc(32, 3);
const USER = "user_a";
const SPACE = "space-1";
const BOT = "bot-1";
const RUNNING_SINCE = new Date("2026-11-06T10:00:00.000Z");
const FIELDS = [
  { label: "Username", hidden: false },
  { label: "Password", hidden: true },
];
const computer: ComputerRef = { id: "comp-1", botId: BOT, kind: "docker", providerRef: "c1" };
const context: AdapterContext = {
  operationId: "1",
  traceId: "1",
  spaceId: SPACE,
  userId: USER,
  signal: new AbortController().signal,
};
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  effects.next = undefined;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of closers.splice(0)) await close();
});

type WorldOptions = {
  /** The connection asks for strict login bots. */
  strict?: boolean;
  attested?: boolean;
  fillWithoutAsking?: boolean;
  /** Outside content already entered the run (upstream's taint flag). */
  tainted?: boolean;
  /** Tool calls recorded for the run, as agent.tool.called events. */
  calledTools?: string[];
  outsideMessage?: boolean;
  trigger?: string;
  ownerStartedRun?: boolean;
  /** Tools this run offers. */
  offered?: string[];
  purchase?: unknown;
  rules?: unknown[];
  preference?: { enabled: boolean; skipApprovals: boolean };
  /** The provider makes the login's authenticator codes. */
  code?: boolean;
};

async function world(options: WorldOptions = {}) {
  const db = providerDatabase();
  const secretStore = new EncryptedSecretStore("test-only-encryption-key");
  const scope = { userId: USER, spaceId: SPACE };
  const provider = await fakeCredentialProvider({
    key: KEY,
    connectionId: "conn1",
    userId: USER,
    fields: [
      { label: "Username", value: USERNAME, hidden: false },
      { label: "Password", value: CANARY, hidden: true },
    ],
    code: CODE,
  });
  closers.push(provider.close);
  vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", `${provider.origin}@${USER}`);
  const store = { prisma: db.prisma, secretStore };
  await saveConnection(store, scope, {
    id: "conn1",
    v: 1,
    label: "Home vault",
    origin: provider.origin,
    key: KEY.toString("base64url"),
    createdAt: "2026-11-01T00:00:00.000Z",
    strict: options.strict ?? false,
  });
  const reference = (item = ITEM): ExternalLoginReference => ({
    v: 1,
    connection: "conn1",
    item,
    fields: FIELDS,
    fillWithoutAsking: options.fillWithoutAsking ?? false,
    ...(options.code && { code: true as const }),
  });
  const saveReference = (name: string, item?: string) =>
    storeBotSecret({
      prisma: db.prisma,
      secretStore,
      scope,
      destination: { name, origin: SITE, auth: { type: "login" } },
      plaintext: encodeExternalLoginReference(reference(item)),
      title: "Tavor",
      credentialProvider: true,
    });
  await saveReference("tavor");
  db.state.bot = {
    id: BOT,
    userId: USER,
    spaceId: SPACE,
    computerId: "comp-1",
    disabledBuiltinTools: [...CODE_CAPABLE_TOOLS],
    archivedAt: null,
    computer: {
      id: "comp-1",
      kind: "docker",
      scope: "dedicated",
      homeRevision: "empty",
      runningSince: RUNNING_SINCE,
    },
  };
  if (options.attested)
    await saveAttestation(store, scope, {
      botId: BOT,
      computerId: "comp-1",
      homeRevision: "empty",
      runningSince: RUNNING_SINCE.toISOString(),
      at: RUNNING_SINCE.toISOString(),
      toolsHash: toolsHash([...CODE_CAPABLE_TOOLS]),
    });
  const acts: unknown[][] = [];
  const browser = {
    describe: () => ({
      id: "stub",
      contractVersion: "1",
      adapterVersion: "0",
      capabilities: { page: true, refs: true, keyless: true },
    }),
    act: vi.fn(async (_computer: unknown, request: { actions: unknown[] }) => {
      acts.push(request.actions);
      return { ok: true, completed: request.actions.length, url: `${SITE}/home`, title: "Home" };
    }),
    purchaseCheck: vi.fn(async () => ({ purchase: options.purchase ?? null })),
  } as unknown as BrowserProvider;
  const secrets: string[] = [];
  const ctx = {
    deps: {
      prisma: {
        ...db.prisma,
        taughtSkill: { findFirst: async () => null },
        computer: { findUnique: async () => null },
        event: {
          findMany: async () =>
            (options.calledTools ?? []).map((name) => ({ payload: { name, executionId: name } })),
        },
      },
      secretStore,
      events: { append: vi.fn(async () => undefined) },
    },
    run: {
      id: "run-1",
      userId: USER,
      spaceId: SPACE,
      botId: BOT,
      threadId: "thread-1",
      trigger: options.trigger ?? "user",
    },
    runId: "run-1",
    bot: { id: BOT, userId: USER, name: "Lab bot" },
    thread: { id: "thread-1", groupId: null as string | null },
    source: {
      ownerStartedRun:
        options.ownerStartedRun ?? isOwnerStartedRun(options.trigger ?? "user", false),
      messagingChannelRun: false,
    },
    context,
    computer: {
      heldForTakeover: false,
      stored: { id: "computer-1" },
      graphicalToolsAllowed: false,
      pageBrowserAllowed: true,
      mode: "private",
      checkpoint: { markDirty: () => {} },
      get: async () => computer,
    },
    tools: {
      disabled: new Set<string>(CODE_CAPABLE_TOOLS),
      builtins: (options.offered ?? ["browser_act", "browser_snapshot"]).map((name) => ({ name })),
      connector: new Map(),
      connectedPlugins: [],
    },
    trust: {
      loadApprovalRules: async () => options.rules ?? [],
      loadAutoReviewPreference: async () =>
        options.preference ?? { enabled: false, skipApprovals: false },
      loadApprovalModel: async () => null,
      loadTrustedSites: async () => new Set<string>(),
      loadTrustedConnectors: async () => new Set<string>(),
      receivedOutsideMessage: async () => options.outsideMessage ?? false,
    },
    providers: { browser },
    secrets,
    state: {
      tainted: options.tainted ?? false,
      earlierAttempt: Promise.resolve(false),
      walletHosts: new Set<string>(),
      screen: {
        unchangedVisualStreak: { count: 0 },
        turn: { mustLook: false, controlFence: undefined },
      },
      reply: { pendingProgress: "", redactor: createStreamingRedactor([]) },
      approval: {},
      effects: { consumedIds: new Set<string>() },
    },
  };
  return { db, secretStore, scope, store, provider, ctx, acts, secrets, saveReference };
}

type World = Awaited<ReturnType<typeof world>>;

const signIn = (name = "tavor") => [
  { kind: "fill_secret", ref: "e1", secret: name, field: "Username" },
  { kind: "fill_secret", ref: "e2", secret: name, field: "Password" },
  { kind: "click", ref: "e3" },
];

function toolRequest(args: Record<string, unknown>, extra: Partial<ToolRequest> = {}): ToolRequest {
  const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
  return {
    name: "browser_act",
    args,
    executionId,
    connectorCall: { tool: "browser_act", args, executionId, route: undefined },
    effectRequest: args,
    resolvedTool: undefined,
    catalogRemapped: false,
    nextApprovedTool: undefined,
    approvedEffectKey: undefined,
    replayEffectToolName: "browser_act",
    fleetSummary: undefined,
    heldForApproval: false,
    purchase: undefined,
    cardUse: undefined,
    loginUse: undefined,
    settingsChange: false,
    ignoresAllowRules: false,
    ...extra,
  };
}

async function prepare(w: World, args: Record<string, unknown>, extra: Partial<ToolRequest> = {}) {
  const request = toolRequest(args, extra);
  const refusal = await prepareToolRequest(w.ctx as never, request);
  return { refusal, request };
}

/**
 * The whole path: prepare, the gate, and the page tool with what the gate let through.
 * `beforeFill` changes the world between the gate and the fill.
 */
async function callTool(w: World, request: ToolRequest, beforeFill?: () => unknown) {
  const gated = await gateToolCall(w.ctx as never, request, undefined);
  if ("result" in gated) return { gated: gated.result };
  await beforeFill?.();
  return { result: await pageBrowserTool(w.ctx as never, gated.call) };
}

/** The approved replay of the card the person saw: what the gate hands over after Allow once. */
async function approvedReplay(
  w: World,
  stored: Record<string, unknown>,
  beforeFill?: () => unknown,
) {
  effects.next = {
    duplicate: true,
    effect: { id: "effect-1", kind: "browser_act", status: "approved", request: stored },
  };
  const { refusal, request } = await prepare(w, stored, {
    nextApprovedTool: "browser_act",
    approvedEffectKey: "approved-key",
  });
  expect(refusal).toBeUndefined();
  return callTool(w, request, beforeFill);
}

/** The page tool reached with this effect as the gate's record of the call. */
function handlerWith(
  w: World,
  args: Record<string, unknown>,
  applied: { duplicate: boolean; effect: Record<string, unknown> } | undefined,
) {
  return pageBrowserTool(
    w.ctx as never,
    {
      name: "browser_act",
      args,
      executionId: JSON.stringify(["pi-tool", "main", "call-1"]),
      applied,
      claimedEffect: true,
      finish: async (value: unknown) => value,
    } as never,
  );
}

const seen = (value: unknown) => JSON.stringify(value);

describe("a provider login is read safely by every reader of saved logins", () => {
  it("has no values to redact, preview or reveal, and reveal shows no provider ids", async () => {
    const w = await world();
    expect(await loadLoginPasswordRedactions(w.db.prisma, w.secretStore, w.scope)).toEqual([]);
    const [item] = await listVaultItems(w.db.prisma, w.secretStore, w.scope, "tavor");
    expect(item?.preview).toEqual({});
    const revealed = await revealBotSecret({
      prisma: w.db.prisma,
      secretStore: w.secretStore,
      scope: w.scope,
      name: "tavor",
    });
    expect(revealed).toEqual({ fields: [] });
    expect(seen(revealed)).not.toContain("conn1");
    expect(seen(revealed)).not.toContain(ITEM);
  });

  it("is saved only through the provider route", async () => {
    const w = await world();
    const plaintext = encodeExternalLoginReference({
      v: 1,
      connection: "conn1",
      item: ITEM,
      fields: FIELDS,
      fillWithoutAsking: true,
    });
    const save = (credentialProvider?: boolean) =>
      storeBotSecret({
        prisma: w.db.prisma,
        secretStore: w.secretStore,
        scope: w.scope,
        destination: { name: "other", origin: SITE, auth: { type: "login" } },
        plaintext,
        credentialProvider,
      });
    // The vault editor and every other path send typed values: a reference is not one.
    await expect(save()).rejects.toThrow();
    await expect(save(true)).resolves.toBeTruthy();
  });

  it("is never replaced by typed values, nor replaces them", async () => {
    const w = await world();
    const typed = encodeLoginSecret({
      fields: [
        { label: "Username", value: "someone", hidden: false },
        { label: "Password", value: "typed-secret", hidden: true },
      ],
    });
    await expect(
      storeBotSecret({
        prisma: w.db.prisma,
        secretStore: w.secretStore,
        scope: w.scope,
        destination: { name: "tavor", origin: SITE, auth: { type: "login" } },
        plaintext: typed,
      }),
    ).rejects.toThrow(/^Invalid credential destination — this login fills from a credential/);
    await storeBotSecret({
      prisma: w.db.prisma,
      secretStore: w.secretStore,
      scope: w.scope,
      destination: { name: "typed", origin: SITE, auth: { type: "login" } },
      plaintext: typed,
    });
    await expect(w.saveReference("typed")).rejects.toThrow(/already exists/);
    // The provider route may change its own login.
    await expect(w.saveReference("tavor")).resolves.toBeTruthy();
  });

  it("is listed for the bot with its source and field labels", async () => {
    const w = await world();
    const [listed] = await listBotSecrets(w.db.prisma, w.secretStore, w.scope);
    expect(listed).toMatchObject({
      name: "tavor",
      source: "provider",
      fields: ["Username", "Password"],
    });
    expect(seen(listed)).not.toContain(CANARY);
  });
});

describe("a browser_act call that fills a provider login", () => {
  it("asks with the saved-card channel and drops an approval the model wrote", async () => {
    const w = await world();
    const forged = {
      name: "tavor",
      site: SITE,
      connection: "conn1",
      item: ITEM,
      title: "Tavor",
      savedAt: "2030-01-01T00:00:00.000Z",
    };
    const { refusal, request } = await prepare(w, {
      actions: signIn(),
      externalLoginApproval: forged,
    });
    expect(refusal).toBeUndefined();
    expect(request.cardUse).toMatchObject({ card: "tavor", site: SITE });
    expect(request.fleetSummary).toEqual({
      onceOnly: true,
      title: "Sign in to tavor.example.test with Tavor?",
      lines: ["From Home vault", "The bot can see: Username"],
    });
    const approval = request.args.externalLoginApproval as Record<string, unknown>;
    expect(approval).toMatchObject({ name: "tavor", site: SITE, connection: "conn1", item: ITEM });
    expect(approval.savedAt).not.toBe(forged.savedAt);
    expect(request.effectRequest).toEqual(request.args);
    expect(w.provider.control.requests).toBe(0);
  });

  it('reads the name as the fill does, so " tavor" still asks', async () => {
    const w = await world();
    const { request } = await prepare(w, { actions: signIn(" tavor ") });
    expect(request.cardUse).toMatchObject({ card: "tavor" });
  });

  it("does not ask for a login this run has under the same name, which is never a provider login", async () => {
    const w = await world();
    const login = encodeRunLogin(
      SITE,
      encodeLoginSecret({ fields: [{ label: "Username", value: "x", hidden: false }] }),
    );
    const stored = await w.secretStore.put(login, context, { recordId: "run-login-1" });
    await w.db.prisma.secret.create({
      data: {
        id: "run-login-1",
        userId: USER,
        spaceId: SPACE,
        kind: runLoginKind("run-1", "tavor"),
        ciphertext: stored.ciphertext,
      },
    });
    const { refusal, request } = await prepare(w, { actions: signIn() });
    expect(refusal).toBeUndefined();
    expect(request.cardUse).toBeUndefined();
  });

  it("drops a model-written approval from a call without a provider login", async () => {
    const w = await world();
    const { request } = await prepare(w, {
      actions: [{ kind: "click", ref: "e1" }],
      externalLoginApproval: { name: "tavor" },
    });
    expect(request.args).toEqual({ actions: [{ kind: "click", ref: "e1" }] });
    expect(request.effectRequest).toEqual(request.args);
  });

  it("fills one provider login per call, never beside a saved card or a purchase", async () => {
    const w = await world();
    await w.saveReference("galil", "c".repeat(26));
    expect(
      (await prepare(w, { actions: [...signIn("tavor"), ...signIn("galil")] })).refusal,
    ).toEqual({ error: "Fill one provider login per browser_act call." });
    await storeBotSecret({
      prisma: w.db.prisma,
      secretStore: w.secretStore,
      scope: w.scope,
      destination: { name: "visa", origin: "", auth: { type: "card" } },
      plaintext: JSON.stringify({ number: "4242424242424242", expMonth: 8, expYear: 2030 }),
    });
    expect(
      (
        await prepare(w, {
          actions: [
            ...signIn(),
            { kind: "fill_card", ref: "e9", card: "visa", site: SITE, field: "number" },
          ],
        })
      ).refusal,
    ).toEqual({ error: expect.stringContaining("separate browser_act calls") });
  });

  it("refuses a sign-in whose button the page says completes a purchase", async () => {
    const w = await world({
      purchase: { steps: [2], site: "tavor.example.test", label: "Pay", amount: "$5" },
    });
    expect((await prepare(w, { actions: signIn() })).refusal).toEqual({
      error: expect.stringContaining("Sign in first; buy in a separate browser_act call."),
    });
    expect(w.provider.control.requests).toBe(0);
  });

  it("refuses a replay that carries a purchase approval, and never writes a card approval", async () => {
    const w = await world();
    const { request } = await prepare(w, { actions: signIn() });
    expect(request.args.cardApproval).toBeUndefined();
    const stored = {
      ...request.args,
      purchaseApproval: { steps: [2], site: "tavor.example.test", label: "Pay", amount: "$5" },
    };
    const replay = await prepare(w, stored, { nextApprovedTool: "browser_act" });
    expect(replay.refusal).toEqual({ error: expect.stringContaining("Sign in first") });
  });

  it("keeps the approval the person saw on a replay, and only for that login", async () => {
    const w = await world();
    const { request } = await prepare(w, { actions: signIn() });
    const replay = await prepare(w, request.args, { nextApprovedTool: "browser_act" });
    expect(replay.refusal).toBeUndefined();
    expect(replay.request.args.externalLoginApproval).toEqual(request.args.externalLoginApproval);
    await w.saveReference("galil", "c".repeat(26));
    const other = await prepare(
      w,
      { ...request.args, actions: signIn("galil") },
      { nextApprovedTool: "browser_act" },
    );
    expect(other.refusal).toEqual({ error: expect.stringContaining("has not approved") });
    const none = await prepare(w, { actions: signIn() }, { nextApprovedTool: "browser_act" });
    expect(none.refusal).toEqual({ error: expect.stringContaining("has not approved") });
  });

  it("does not ask when the login fills without asking on a strict login bot", async () => {
    const strict = await world({ fillWithoutAsking: true, strict: true, attested: true });
    const { refusal, request } = await prepare(strict, {
      actions: signIn(),
      externalLoginApproval: { name: "tavor" },
    });
    expect(refusal).toBeUndefined();
    expect(request.cardUse).toBeUndefined();
    expect(request.args.externalLoginApproval).toBeUndefined();
    // On a bot that is not a strict login bot the switch does nothing: it asks.
    const loose = await world({ fillWithoutAsking: true });
    expect((await prepare(loose, { actions: signIn() })).request.cardUse).toBeTruthy();
  });

  it("asks despite Fill without asking once content from outside the site's pages entered the run", async () => {
    const asks = async (options: WorldOptions) =>
      Boolean(
        (
          await prepare(
            await world({ fillWithoutAsking: true, strict: true, attested: true, ...options }),
            { actions: signIn() },
          )
        ).request.cardUse,
      );
    // Clean, or only the site's own pages were read: no card.
    expect(await asks({})).toBe(false);
    expect(
      await asks({
        tainted: true,
        calledTools: ["browser_navigate", "browser_snapshot", "list_secrets"],
      }),
    ).toBe(false);
    // A connector or MCP read (such as chat history), a fetched page, email or a message from
    // someone else: the card.
    expect(
      await asks({ tainted: true, calledTools: ["browser_navigate", "mcp__chats__read_chat"] }),
    ).toBe(true);
    expect(await asks({ tainted: true, calledTools: ["web_fetch"] })).toBe(true);
    expect(await asks({ tainted: true, calledTools: ["read_email"] })).toBe(true);
    // A chat connector's tools, under any server name the owner gave it.
    for (const name of [
      "mcp__messages__read_chat",
      "mcp__messages__list_chats",
      "mcp__x__read_chat",
    ])
      expect(await asks({ tainted: true, calledTools: ["browser_navigate", name] }), name).toBe(
        true,
      );
    expect(
      await asks({ tainted: true, calledTools: ["browser_snapshot"], outsideMessage: true }),
    ).toBe(true);
    // Tainted with no record of what was read: the card.
    expect(await asks({ tainted: true })).toBe(true);
  });

  it("refuses a fill without the card once outside content entered the run after the card was skipped", async () => {
    const w = await world({ fillWithoutAsking: true, strict: true, attested: true });
    const { request } = await prepare(w, { actions: signIn() });
    expect(request.cardUse).toBeUndefined();
    // A parallel call brought outside content in before the fill ran.
    w.ctx.state.tainted = true;
    (w.ctx.deps.prisma as { event: { findMany: () => Promise<unknown[]> } }).event.findMany =
      async () => [{ payload: { name: "web_fetch" } }];
    const { result } = await callTool(w, request);
    expect(seen(result)).toContain("has not approved");
    expect(w.provider.control.requests).toBe(0);
  });

  describe("who may fill", () => {
    const refused = async (w: World, pattern: RegExp | string = /request_takeover/) => {
      const { refusal } = await prepare(w, { actions: signIn() });
      expect(refusal).toEqual({ error: expect.stringMatching(pattern) });
      expect(w.provider.control.requests).toBe(0);
    };

    it.each(["bot_message", "webhook", "messaging", "reaction", "spawn", "tickets", "skill"])(
      "refuses a %s run",
      async (trigger) => {
        await refused(await world({ trigger, ownerStartedRun: false }));
      },
    );

    it("refuses a channel, a group chat, another person's run and a helper", async () => {
      const channel = await world();
      channel.ctx.source.messagingChannelRun = true;
      await refused(channel);
      const group = await world();
      group.ctx.thread.groupId = "group-1";
      await refused(group);
      const someoneElse = await world();
      someoneElse.ctx.bot.userId = "user_b";
      await refused(someoneElse);
      const helper = await world();
      const { refusal } = await prepare(
        helper,
        { actions: signIn() },
        { executionId: JSON.stringify(["pi-tool", "subagent-1", "call-1"]) },
      );
      expect(refusal).toEqual({ error: expect.stringContaining("Helpers") });
    });

    it("refuses in a Space shared with other people", async () => {
      const w = await world();
      w.db.state.members = 2;
      await refused(w, /shared/);
    });

    it("refuses once the deployment no longer names the provider for this person", async () => {
      const w = await world();
      vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", `${w.provider.origin}@user_b`);
      await refused(w);
    });

    it("refuses a bot that is not a strict login bot when the connection asks for one", async () => {
      await refused(await world({ strict: true }), /strict login bot/);
      const offered = await world({ strict: true, attested: true, offered: ["shell"] });
      await refused(offered, /strict login bot/);
      const ok = await world({ strict: true, attested: true });
      expect((await prepare(ok, { actions: signIn() })).refusal).toBeUndefined();
    });

    it("lets a routine run fill, which counts as owner-started", async () => {
      const w = await world({ trigger: "routine" });
      expect(w.ctx.source.ownerStartedRun).toBe(true);
      const { refusal, request } = await prepare(w, { actions: signIn() });
      expect(refusal).toBeUndefined();
      expect(request.cardUse).toBeTruthy();
    });
  });
});

describe("the approval gate asks for a provider login every time", () => {
  it.each([
    ["Ask", { enabled: false, skipApprovals: false }, []],
    ["Never ask", { enabled: false, skipApprovals: true }, []],
    ["Auto", { enabled: true, skipApprovals: false }, []],
    [
      "Always allow browser_act",
      { enabled: false, skipApprovals: false },
      [{ effect: "always_allow", matchKind: "tool", matchValue: "browser_act" }],
    ],
  ])("shows the card in %s", async (_mode, preference, rules) => {
    const w = await world({ preference, rules });
    const { request } = await prepare(w, { actions: signIn() });
    const { gated } = await callTool(w, request);
    expect(gated).toBe(PAUSED);
    expect(w.acts).toEqual([]);
    expect(w.provider.control.requests).toBe(0);
  });

  it("refuses in a webhook run, even for a login that fills without asking", async () => {
    for (const fillWithoutAsking of [false, true]) {
      const w = await world({ trigger: "webhook", ownerStartedRun: false, fillWithoutAsking });
      const { refusal } = await prepare(w, { actions: signIn() });
      expect(refusal).toEqual({ error: expect.stringContaining("request_takeover") });
    }
  });
});

describe("the fill", () => {
  let sink: ReturnType<typeof createTestSink>;
  beforeEach(() => {
    sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
  });

  async function approvedSignIn(w: World) {
    const { request } = await prepare(w, { actions: signIn() });
    return approvedReplay(w, request.args);
  }

  it("types the provider's fields after Allow once, hidden from the model and the logs", async () => {
    const w = await world();
    const { result } = await approvedSignIn(w);
    expect(w.acts).toEqual([
      [
        { kind: "fill", ref: "e1", text: USERNAME, origin: SITE, field: "username" },
        { kind: "fill", ref: "e2", text: CANARY, origin: SITE, field: "password" },
        { kind: "click", ref: "e3" },
      ],
    ]);
    // One request serves both fields of the call.
    expect(w.provider.control.fills).toBe(1);
    for (const form of [CANARY, encodeURIComponent(CANARY), Buffer.from(CANARY).toString("base64")])
      expect(w.secrets).toContain(form);
    expect(seen(result)).not.toContain(CANARY);
    const logged = seen(sink.events);
    expect(logged).not.toContain(CANARY);
    expect(logged).not.toContain(USERNAME);
    expect(logged).toContain("credential_provider_fill");
    expect(logged).toContain('"provided"');
  });

  it("types nothing without the gate's proof that a person approved this very call", async () => {
    const w = await world();
    const { request } = await prepare(w, { actions: signIn() });
    const approved = { id: "effect-1", status: "approved", request: request.args };
    const other = { ...(request.args.externalLoginApproval as object), item: "c".repeat(26) };
    for (const [args, applied] of [
      // Reached without the gate's record, or with one nobody approved: Never ask ends at
      // "executing" too, so that is no proof.
      [request.args, undefined],
      [request.args, { duplicate: false, effect: approved }],
      [request.args, { duplicate: true, effect: { ...approved, status: "intended" } }],
      [request.args, { duplicate: true, effect: { ...approved, status: "executing" } }],
      // An approval in the arguments that is not the one stored, or not for this login.
      [
        { ...request.args, externalLoginApproval: other },
        { duplicate: true, effect: approved },
      ],
      [request.args, { duplicate: true, effect: { ...approved, request: { actions: [] } } }],
    ] as const) {
      const result = await handlerWith(w, args, applied as never);
      expect(seen(result)).toContain("has not approved this sign-in");
    }
    expect(w.acts).toEqual([]);
    expect(w.provider.control.requests).toBe(0);
  });

  it("types nothing when the login changed after the person approved it", async () => {
    const w = await world();
    const { request } = await prepare(w, { actions: signIn() });
    await w.saveReference("tavor");
    const { result, gated } = await approvedReplay(w, request.args);
    expect(seen(result ?? gated)).toMatch(/not approved|has not approved/);
    expect(w.acts).toEqual([]);
    expect(w.provider.control.requests).toBe(0);
  });

  it("fills without asking on a strict login bot", async () => {
    const w = await world({ fillWithoutAsking: true, strict: true, attested: true });
    const { request } = await prepare(w, { actions: signIn() });
    const { result, gated } = await callTool(w, request);
    expect(gated).toBeUndefined();
    expect(seen(result)).not.toContain(CANARY);
    expect(w.acts[0]).toContainEqual(expect.objectContaining({ text: CANARY }));
  });

  it("resolves a single field through resolveLoginFill only with its tool call", async () => {
    const w = await world({ fillWithoutAsking: true, strict: true, attested: true });
    const input = {
      prisma: w.db.prisma,
      secretStore: w.secretStore,
      scope: w.scope,
      runId: "run-1",
      name: "tavor",
      field: "Password",
    };
    expect(await resolveLoginFill(input)).toEqual({ error: PROVIDER_FILL_FAILED });
    const external = providerFillFor(
      w.ctx as never,
      { args: {}, executionId: "call-1", claimedEffect: false } as never,
    );
    expect(await resolveLoginFill({ ...input, external })).toMatchObject({
      text: CANARY,
      hidden: true,
      origin: SITE,
    });
    expect(await resolveLoginFill({ ...input, external, field: "PIN" })).toEqual({
      error: 'This login has no field named "PIN". Its fields: Username, Password.',
    });
  });

  it.each<ProviderBehavior>([
    "refused",
    "unavailable",
    "rate_limited",
    "bad_signature",
    "wrong_fields",
    "wrong_item",
    "garbled",
    "other_case",
  ])("fails closed and types nothing when the provider answer is %s", async (behavior) => {
    const w = await world();
    w.provider.control.behavior = behavior;
    const { result } = await approvedSignIn(w);
    expect(seen(result)).toContain(PROVIDER_FILL_FAILED);
    expect(seen(result)).toContain('"completed":0');
    expect(w.acts).toEqual([]);
    expect(seen(sink.events)).not.toContain(CANARY);
  });

  it("fails closed when the connection is gone, unpaired or no longer allowed", async () => {
    const gone = await world();
    const { request } = await prepare(gone, { actions: signIn() });
    const forget = () =>
      gone.db.prisma.secret.deleteMany({ where: { kind: "credential-provider:conn1" } });
    expect(seen((await approvedReplay(gone, request.args, forget)).result)).toContain(
      PROVIDER_FILL_FAILED,
    );
    const unpaired = await world();
    const first = await prepare(unpaired, { actions: signIn() });
    const revoke = () =>
      saveConnection(unpaired.store, unpaired.scope, {
        id: "conn1",
        v: 1,
        label: "Home vault",
        origin: unpaired.provider.origin,
        createdAt: "2026-11-01T00:00:00.000Z",
        strict: false,
        revokedAt: "2026-11-06T00:00:00.000Z",
      });
    expect(seen((await approvedReplay(unpaired, first.request.args, revoke)).result)).toContain(
      PROVIDER_FILL_FAILED,
    );
    const removed = await world();
    const asked = await prepare(removed, { actions: signIn() });
    const unlist = () => vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", "");
    expect(seen((await approvedReplay(removed, asked.request.args, unlist)).result)).toContain(
      PROVIDER_FILL_FAILED,
    );
    for (const w of [gone, unpaired, removed]) expect(w.acts).toEqual([]);
  });

  it("fails closed when the provider does not answer in 10 seconds", {
    timeout: 20_000,
  }, async () => {
    const w = await world();
    w.provider.control.behavior = "hang";
    const { result } = await approvedSignIn(w);
    expect(seen(result)).toContain(PROVIDER_FILL_FAILED);
    expect(w.acts).toEqual([]);
  });

  it("checks again at the fill that the bot is still a strict login bot", async () => {
    const w = await world({ strict: true, attested: true });
    const { request } = await prepare(w, { actions: signIn() });
    const shellRan = () => {
      w.db.state.codeEffects = 1;
    };
    expect(seen((await approvedReplay(w, request.args, shellRan)).result)).toContain(
      "strict login bot",
    );
    expect(w.provider.control.requests).toBe(0);
  });
});

describe("strict login bots", () => {
  async function attested(change: (w: World) => void) {
    const w = await world({ attested: true });
    change(w);
    return strictLoginBotAttested(w.store as never, { botId: BOT, userId: USER, spaceId: SPACE });
  }

  it("survives a stop, sleep or restart that keeps or restores the home saved since", async () => {
    const computerOf = (w: World) => w.db.state.bot!.computer!;
    // Sleep and wake: a new start, and a home saved after the attestation.
    expect(
      await attested((w) => {
        computerOf(w).runningSince = new Date("2026-11-06T15:00:00.000Z");
        computerOf(w).homeRevision = "rev-saved-at-sleep";
        computerOf(w).homeRevisionAt = new Date("2026-11-06T14:59:00.000Z");
      }),
    ).toBe(true);
    // A stop with nothing saved, as a mounted home is.
    expect(
      await attested((w) => {
        computerOf(w).runningSince = null;
      }),
    ).toBe(true);
  });

  it("holds only while the attested computer, its emptied home and the tools stay as they were", async () => {
    expect(await attested(() => {})).toBe(true);
    const computerOf = (w: World) => w.db.state.bot!.computer!;
    for (const change of [
      (w: World) => {
        w.db.state.bot!.disabledBuiltinTools = CODE_CAPABLE_TOOLS.filter(
          (tool) => tool !== "shell",
        );
      },
      (w: World) => {
        w.db.state.bot!.disabledBuiltinTools = [...CODE_CAPABLE_TOOLS, "web_fetch"];
      },
      (w: World) => {
        computerOf(w).id = "comp-2";
      },
      (w: World) => {
        computerOf(w).scope = "team";
      },
      (w: World) => {
        computerOf(w).kind = "desktop";
      },
      // Only computers this server runs itself, for now.
      (w: World) => {
        computerOf(w).kind = "e2b";
      },
      // A home saved before the attestation, brought back: what was planted then is back too.
      (w: World) => {
        computerOf(w).homeRevision = "rev-before";
        computerOf(w).homeRevisionAt = new Date("2026-11-06T09:00:00.000Z");
      },
      (w: World) => {
        computerOf(w).homeRevision = "rev-unknown-time";
        computerOf(w).homeRevisionAt = null;
      },
      // A tool that runs code ran on it since.
      (w: World) => {
        w.db.state.codeEffects = 1;
      },
      (w: World) => {
        w.db.state.bot = undefined;
      },
    ])
      expect(await attested(change)).toBe(false);
    const never = await world();
    expect(
      await strictLoginBotAttested(never.store as never, {
        botId: BOT,
        userId: USER,
        spaceId: SPACE,
      }),
    ).toBe(false);
  });

  it("classifies every built-in tool, so a new one can't slip past the strict check", () => {
    const all = new Set<string>([...BUILTIN_TOOL_NAMES, ...BUILTIN_AGENT_TOOL_NAMES]);
    const code = new Set<string>(CODE_CAPABLE_TOOLS);
    const unclassified = [...all].filter(
      (tool) => !code.has(tool) && !NOT_CODE_CAPABLE_TOOLS.has(tool),
    );
    expect(unclassified).toEqual([]);
    expect([...code].filter((tool) => NOT_CODE_CAPABLE_TOOLS.has(tool))).toEqual([]);
    // Every one of them can be turned off in a bot's settings.
    expect(
      CODE_CAPABLE_TOOLS.filter(
        (tool) => !(BUILTIN_TOOL_NAMES as readonly string[]).includes(tool),
      ),
    ).toEqual([]);
  });
});

describe("review fixes", () => {
  let sink: ReturnType<typeof createTestSink>;
  beforeEach(() => {
    sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
  });
  const events = () =>
    sink.events.filter((event) => JSON.stringify(event).includes("credential_provider_fill"));

  it("records a refusal at the card as a denied tool call, not a revealed credential", async () => {
    audit.record.mockClear();
    const w = await world({ trigger: "bot_message", ownerStartedRun: false });
    await prepare(w, { actions: signIn() });
    expect(events()).toEqual([]);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "tool.call",
        outcome: "denied",
        target: expect.objectContaining({ id: "browser_act" }),
        metadata: expect.objectContaining({
          reason: "credential_provider_not_owner_started",
          stage: "card",
          connectionId: "conn1",
        }),
      }),
    );
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(CANARY);
  });

  it("types nothing when a purchase approval rides on the approved sign-in", async () => {
    const w = await world();
    const { request } = await prepare(w, { actions: signIn() });
    const args = {
      ...request.args,
      purchaseApproval: { steps: [2], site: "tavor.example.test", label: "Pay", amount: "$5" },
    };
    const result = await handlerWith(w, args, {
      duplicate: true,
      effect: { id: "effect-1", status: "approved", request: args },
    });
    expect(seen(result)).toContain("Sign in first");
    expect(w.provider.control.requests).toBe(0);
    expect(events()).toEqual([]);
    expect(JSON.stringify(audit.record.mock.calls)).toContain("credential_provider_with_purchase");
  });

  it("keeps only catalog items that follow the rules", () => {
    const item = {
      id: ITEM,
      title: "Tavor",
      urls: [SITE],
      revision: 1,
      fields: [
        { label: "Username", hidden: false },
        { label: "Password", hidden: true },
      ],
    };
    const colliding = {
      ...item,
      id: "c".repeat(26),
      fields: [
        { label: "PIN", hidden: true },
        { label: "pin", hidden: true },
      ],
    };
    expect(parseProviderCatalog(JSON.stringify({ items: [item, colliding] }))).toEqual([item]);
    expect(() => parseProviderCatalog("{}")).toThrow();
  });

  it("counts a home saved after it was emptied, not one saved before", async () => {
    const w = await world();
    await saveAttestation(w.store, w.scope, {
      botId: BOT,
      computerId: "comp-1",
      homeRevision: "empty",
      runningSince: null,
      at: "2026-11-06T10:00:00.000Z",
      emptiedAt: "2026-11-06T10:05:00.000Z",
      toolsHash: toolsHash([...CODE_CAPABLE_TOOLS]),
    });
    const check = () =>
      strictLoginBotAttested(w.store as never, { botId: BOT, userId: USER, spaceId: SPACE });
    const computer = w.db.state.bot!.computer!;
    computer.homeRevision = "rev-x";
    computer.homeRevisionAt = new Date("2026-11-06T10:03:00.000Z");
    expect(await check()).toBe(false);
    computer.homeRevisionAt = new Date("2026-11-06T10:06:00.000Z");
    expect(await check()).toBe(true);
  });
});

describe("a provider login's authenticator code", () => {
  let sink: ReturnType<typeof createTestSink>;
  beforeEach(() => {
    sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
  });

  const withCode = (name = "tavor") => [
    ...signIn(name).slice(0, 2),
    { kind: "fill_code", ref: "e4", secret: name },
    { kind: "click", ref: "e3" },
  ];

  it("is listed for the bot as a saved key is, never with the key", async () => {
    const w = await world({ code: true });
    const [listed] = await listBotSecrets(w.db.prisma, w.secretStore, w.scope);
    expect(listed).toMatchObject({ name: "tavor", source: "provider", authenticatorCode: true });
    const plain = await world();
    const [other] = await listBotSecrets(plain.db.prisma, plain.secretStore, plain.scope);
    expect(other).not.toHaveProperty("authenticatorCode");
  });

  it("asks with a card that says it types the code, and approves only a call that names it", async () => {
    const w = await world({ code: true });
    const { refusal, request } = await prepare(w, { actions: withCode() });
    expect(refusal).toBeUndefined();
    expect(request.fleetSummary?.lines).toContain("This types the login's authenticator code.");
    expect(request.args.externalLoginApproval).toMatchObject({ name: "tavor", code: true });
    // A sign-in approved without the code does not cover a replay that adds it, nor the reverse.
    const plain = await prepare(w, { actions: signIn() });
    for (const [approved, actions] of [
      [plain.request.args.externalLoginApproval, withCode()],
      [request.args.externalLoginApproval, signIn()],
    ]) {
      const replay = await prepare(
        w,
        { actions, externalLoginApproval: approved },
        { nextApprovedTool: "browser_act" },
      );
      expect(replay.refusal).toEqual({ error: expect.stringContaining("has not approved") });
    }
    expect(w.provider.control.requests).toBe(0);
  });

  it("is refused before the card for a login whose provider makes no codes", async () => {
    const w = await world();
    expect((await prepare(w, { actions: withCode() })).refusal).toEqual({
      error: NO_AUTHENTICATOR_KEY,
    });
    expect(w.provider.control.requests).toBe(0);
  });

  it("types the provider's code after Allow once, hidden from the model and the logs, once per run", async () => {
    const w = await world({ code: true });
    const { request } = await prepare(w, { actions: withCode() });
    const { result } = await approvedReplay(w, request.args);
    expect(w.acts).toEqual([
      [
        { kind: "fill", ref: "e1", text: USERNAME, origin: SITE, field: "username" },
        { kind: "fill", ref: "e2", text: CANARY, origin: SITE, field: "password" },
        { kind: "fill", ref: "e4", text: CODE, origin: SITE, field: "code" },
        { kind: "click", ref: "e3" },
      ],
    ]);
    expect(w.provider.control).toMatchObject({ fills: 1, codes: 1 });
    expect(w.secrets).toContain(CODE);
    expect(seen(result)).not.toContain(CODE);
    const logged = seen(sink.events);
    expect(logged).not.toContain(CODE);
    expect(logged).toContain("credential_provider_code");
    // The same code again in this run is a replay: refused as a saved key's is.
    const again = await approvedReplay(w, request.args);
    expect(seen(again.result)).toContain("already typed in this run");
    expect(w.acts).toHaveLength(1);
  });

  it("types the code without asking where the login fills without asking", async () => {
    const w = await world({ code: true, fillWithoutAsking: true, strict: true, attested: true });
    const { request } = await prepare(w, {
      actions: [{ kind: "fill_code", ref: "e4", secret: "tavor" }],
    });
    const { result, gated } = await callTool(w, request);
    expect(gated).toBeUndefined();
    expect(seen(result)).not.toContain(CODE);
    expect(w.acts).toEqual([
      [{ kind: "fill", ref: "e4", text: CODE, origin: SITE, field: "code" }],
    ]);
  });

  it.each<ProviderBehavior>(["refused", "bad_signature", "wrong_item", "garbled", "expired"])(
    "fails closed and types nothing when the provider's code answer is %s",
    async (behavior) => {
      const w = await world({ code: true, fillWithoutAsking: true, strict: true, attested: true });
      w.provider.control.behavior = behavior;
      const { request } = await prepare(w, {
        actions: [{ kind: "fill_code", ref: "e4", secret: "tavor" }],
      });
      const { result } = await callTool(w, request);
      expect(seen(result)).toContain(PROVIDER_FILL_FAILED);
      expect(w.acts).toEqual([]);
      expect(seen(sink.events)).not.toContain(CODE);
    },
  );

  it("is stopped as a saved key is, without asking the provider", async () => {
    const w = await world({ code: true, fillWithoutAsking: true, strict: true, attested: true });
    for (const row of w.db.vaultRows()) row.codesStoppedAt = new Date();
    const { request } = await prepare(w, {
      actions: [{ kind: "fill_code", ref: "e4", secret: "tavor" }],
    });
    const { result } = await callTool(w, request);
    expect(seen(result)).toContain("saved key may be wrong");
    expect(w.provider.control.requests).toBe(0);
  });

  it("is resolved through resolveLoginFill only with its tool call", async () => {
    const w = await world({ code: true, fillWithoutAsking: true, strict: true, attested: true });
    const input = {
      prisma: w.db.prisma,
      secretStore: w.secretStore,
      scope: w.scope,
      runId: "run-1",
      name: "tavor",
      field: "Authenticator code ",
      code: true as const,
    };
    expect(await resolveLoginFill(input)).toEqual({ error: PROVIDER_FILL_FAILED });
    const externalCode = providerCodeFor(
      w.ctx as never,
      { args: {}, executionId: "call-1", claimedEffect: false } as never,
    );
    const resolved = await resolveLoginFill({ ...input, externalCode });
    expect(resolved).toMatchObject({ text: CODE, hidden: true, origin: SITE });
    expect(resolved).toHaveProperty("login.id");
    expect((resolved as { codeEnds: number }).codeEnds).toBeGreaterThan(Date.now());
  });
});
