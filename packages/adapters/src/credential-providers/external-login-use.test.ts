import type {
  AdapterContext,
  AgentToolCompletion,
  BrowserProvider,
  ComputerRef,
} from "@rakazo/adapter-kit";
import type { ExternalLoginReference } from "@rakazo/contracts";
import { encodeExternalLoginReference, encodeLoginSecret } from "@rakazo/contracts";
import { createStreamingRedactor } from "@rakazo/core";
import type * as DbModule from "@rakazo/db";
import { runLoginKind } from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApprovedEffectReplayQueue } from "../approvals/approval-effect.js";
import { vaultProvider } from "../providers/credential/configured.js";
import { routineWatchNote } from "../routines/routine-watch.prompt.js";
import { savedSecrets, scriptSource, secretFinder } from "../routines/script-source.js";
import type * as RunContextModule from "../runs/assembly/run-context.js";
import type * as RunEffectsModule from "../runs/lifecycle/run-effects.js";
import type * as RunLifecycleModule from "../runs/lifecycle/run-lifecycle.js";
import { gateToolCall } from "../runs/tools/run-tool-gate.js";
import type { ToolRequest } from "../runs/tools/run-tool-request.js";
import { prepareToolRequest } from "../runs/tools/run-tool-request.js";
import { applyTool } from "../runs/tools/run-tools.js";
import { pageBrowserTool } from "../runs/tools/run-tools-computer.js";
import { memoryTools } from "../runs/tools/run-tools-memory.js";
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
import {
  createConnection,
  loadConnection,
  saveCatalog,
  saveConnection,
} from "./credential-provider-store.js";
import { NO_AUTHENTICATOR_KEY, PROVIDER_FILL_FAILED } from "./external-login.prompt.js";
import {
  findProviderLogin,
  parseProviderCatalog,
  providerCodeFor,
  providerFillFor,
} from "./external-login-use.js";
import type { ProviderBehavior } from "./external-login-use.test-support.js";
import {
  fakeCredentialProvider,
  providerDatabase,
  sealVaultValues,
} from "./external-login-use.test-support.js";

// The gate's own storage and pause are stubbed: the gate's decision is real.
const PAUSED = { paused: "approval card shown" };
vi.mock("../runs/lifecycle/run-effects.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RunEffectsModule>()),
  recordEffect: async (
    _deps: unknown,
    _run: unknown,
    kind: string,
    key: string,
    request: unknown,
  ) => ({
    duplicate: false,
    effect: { id: "effect-1", kind, idempotencyKey: key, status: "intended", request },
  }),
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
}));

const CANARY = "CANARY-unit-q7Zp2x+/=";
const CODE = "719305";
const USERNAME = "alex@example.test";
const SITE = "https://bank.example.test";
/** A call a helper makes, which never fills a provider login. */
const fromHelper = { executionId: JSON.stringify(["pi-tool", "subagent-1", "call-1"]) };
const ITEM = "item0000000000000000000001";
const KEY = Buffer.alloc(32, 3);
const USER = "user_a";
const SPACE = "space-1";
const BOT = "bot-1";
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

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of closers.splice(0)) await close();
});

type WorldOptions = {
  /** The login's other sites. */
  alsoOn?: string[];
  /** Tools this run offers. */
  offered?: string[];
  purchase?: unknown;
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
  await createConnection(
    store,
    scope,
    {
      id: "conn1",
      v: 1,
      label: "Home vault",
      origin: provider.origin,
      key: KEY.toString("base64url"),
      createdAt: "2026-11-01T00:00:00.000Z",
    },
    2,
  );
  const reference = (item = ITEM): ExternalLoginReference => ({
    v: 1,
    connection: "conn1",
    item,
    fields: FIELDS,
    ...(options.code && { code: true as const }),
  });
  const saveReference = (name: string, item?: string) =>
    storeBotSecret({
      prisma: db.prisma,
      secretStore,
      scope,
      destination: { name, origin: SITE, auth: { type: "login" } },
      plaintext: encodeExternalLoginReference(reference(item)),
      title: "Bank",
      credentialProvider: true,
      alsoOn: options.alsoOn,
    });
  await saveReference("bank");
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
      trigger: "user",
    },
    task: { prompt: "Sign in to the site." },
    runId: "run-1",
    bot: { id: BOT, userId: USER, name: "Login bot" },
    thread: { id: "thread-1", groupId: null as string | null },
    source: {
      ownerStartedRun: true,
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
      disabled: new Set<string>(),
      builtins: (options.offered ?? ["browser_act", "browser_snapshot"]).map((name) => ({ name })),
      connector: new Map(),
      connectedPlugins: [],
      approvedReplays: createApprovedEffectReplayQueue([]),
    },
    trust: {
      loadApprovalRules: async () => [],
      loadAutoReviewPreference: async () => ({ enabled: false, skipApprovals: false }),
      loadApprovalModel: async () => null,
      receivedOutsideMessage: async () => false,
    },
    providers: { browser },
    secrets,
    state: {
      outsideText: "",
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

const signIn = (name = "bank") => [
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

/** The page tool reached with these arguments, as the gate hands a call over. */
function handlerWith(w: World, args: Record<string, unknown>) {
  return pageBrowserTool(
    w.ctx as never,
    {
      name: "browser_act",
      args,
      executionId: JSON.stringify(["pi-tool", "main", "call-1"]),
      claimedEffect: true,
      finish: async (value: unknown) => value,
    } as never,
  );
}

/** A sign-in from prepare through the gate to the page tool. */
async function signInCall(
  w: World,
  actions: Record<string, unknown>[] = signIn(),
  beforeFill?: () => unknown,
) {
  const { refusal, request } = await prepare(w, { actions });
  expect(refusal).toBeUndefined();
  return callTool(w, request, beforeFill);
}

const seen = (value: unknown) => JSON.stringify(value);

describe("a provider login is read safely by every reader of saved logins", () => {
  it("uses the direct vault through the browser gate and drops a fill revoked in flight", async () => {
    const w = await world();
    const provider = vaultProvider("1password")!;
    const access = { vaultId: "shared", token: "fake-service-account" };
    await saveConnection(w.store, w.scope, {
      id: "conn1",
      v: 1,
      label: "Work",
      createdAt: new Date().toISOString(),
      origin: provider.id,
      access,
    });
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", provider.id);
    const result = {
      fields: [
        { label: "Username", value: USERNAME, hidden: false },
        { label: "Password", value: CANARY, hidden: true },
      ],
    };
    const read = vi.spyOn(provider, "read").mockResolvedValue(result);
    await signInCall(w);
    expect(seen(w.acts)).toContain(CANARY);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toEqual(access);
    w.acts.length = 0;
    read.mockImplementationOnce(async () => {
      vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", "");
      return result;
    });
    expect(seen(await signInCall(w))).toContain(PROVIDER_FILL_FAILED);
    expect(w.acts).toHaveLength(0);
  });

  it("has no values to redact, preview or reveal, and reveal shows no provider ids", async () => {
    const w = await world();
    expect(await loadLoginPasswordRedactions(w.db.prisma, w.secretStore, w.scope)).toEqual([]);
    const [item] = await listVaultItems(w.db.prisma, w.secretStore, w.scope, "bank");
    expect(item?.preview).toEqual({});
    const revealed = await revealBotSecret({
      prisma: w.db.prisma,
      secretStore: w.secretStore,
      scope: w.scope,
      name: "bank",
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
        destination: { name: "bank", origin: SITE, auth: { type: "login" } },
        plaintext: typed,
      }),
    ).rejects.toThrow(/^This login fills from a credential provider/);
    await storeBotSecret({
      prisma: w.db.prisma,
      secretStore: w.secretStore,
      scope: w.scope,
      destination: { name: "typed", origin: SITE, auth: { type: "login" } },
      plaintext: typed,
    });
    await expect(w.saveReference("typed")).rejects.toThrow(/already exists/);
    // The provider route may change its own login.
    await expect(w.saveReference("bank")).resolves.toBeTruthy();
  });

  it("is listed for the bot with its source and field labels", async () => {
    const w = await world();
    const [listed] = await listBotSecrets(w.db.prisma, w.secretStore, w.scope);
    expect(listed).toMatchObject({
      name: "bank",
      source: "provider",
      fields: ["Username", "Password"],
    });
    expect(seen(listed)).not.toContain(CANARY);
  });

  it("is decrypted once for the bot's list", async () => {
    const w = await world();
    const load = vi.spyOn(w.secretStore, "load");
    await listBotSecrets(w.db.prisma, w.secretStore, w.scope);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("a browser_act call that fills a provider login", () => {
  it("asks for no approval of its own and leaves the call as the model wrote it", async () => {
    const w = await world();
    const args = { actions: signIn() };
    const { refusal, request } = await prepare(w, args);
    expect(refusal).toBeUndefined();
    expect(request.cardUse).toBeUndefined();
    expect(request.fleetSummary).toBeUndefined();
    expect(request.args).toEqual(args);
    expect(w.provider.control.requests).toBe(0);
  });

  it('reads the name as the fill does, so " bank" is checked too', async () => {
    const w = await world();
    expect((await prepare(w, { actions: signIn(" bank ") }, fromHelper)).refusal).toEqual({
      error: expect.stringContaining("Helpers"),
    });
  });

  it("does not check a login this run has under the same name, which is never a provider login", async () => {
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
        kind: runLoginKind("run-1", "bank"),
        ciphertext: stored.ciphertext,
      },
    });
    expect((await prepare(w, { actions: signIn() }, fromHelper)).refusal).toBeUndefined();
  });

  it("fills one provider login per call, never beside a saved card or a purchase", async () => {
    const w = await world();
    await w.saveReference("galil", "c".repeat(26));
    expect(
      (await prepare(w, { actions: [...signIn("bank"), ...signIn("galil")] })).refusal,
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
      purchase: { steps: [2], site: "bank.example.test", label: "Pay", amount: "$5" },
    });
    expect((await prepare(w, { actions: signIn() })).refusal).toEqual({
      error: expect.stringContaining("Sign in first; buy in a separate browser_act call."),
    });
    expect(w.provider.control.requests).toBe(0);
  });

  it("refuses an approved purchase riding on the sign-in", async () => {
    const w = await world();
    const replay = await prepare(
      w,
      {
        actions: signIn(),
        purchaseApproval: { steps: [2], site: "bank.example.test", label: "Pay", amount: "$5" },
      },
      { nextApprovedTool: "browser_act" },
    );
    expect(replay.refusal).toEqual({ error: expect.stringContaining("Sign in first") });
  });

  it("stops a bot outside a collection grant before contacting the provider", async () => {
    const w = await world();
    const connection = (await loadConnection(w.store, USER, "conn1"))!;
    await saveCatalog(
      w.store,
      w.scope,
      connection,
      [],
      { key: "credential-provider-catalog:test", fence: 1 },
      false,
      { selected: { id: "work", name: "Work" }, bots: ["another"] },
    );
    const { refusal } = await prepare(w, { actions: signIn() });
    expect(refusal).toEqual({ error: PROVIDER_FILL_FAILED });
    expect(w.provider.control.requests).toBe(0);
  });

  it("refuses a helper, which fills nothing itself", async () => {
    const w = await world();
    const { refusal } = await prepare(w, { actions: signIn() }, fromHelper);
    expect(refusal).toEqual({ error: expect.stringContaining("Helpers") });
    expect(w.provider.control.requests).toBe(0);
  });
});

describe("a vault whose values are under its own key", () => {
  const typed = encodeLoginSecret({
    fields: [
      { label: "Username", value: "someone", hidden: false },
      { label: "Password", value: "typed-secret", hidden: true },
    ],
  });

  async function sealedWorld() {
    const w = await world();
    await storeBotSecret({
      prisma: w.db.prisma,
      secretStore: w.secretStore,
      scope: w.scope,
      destination: { name: "typed", origin: SITE, auth: { type: "login" } },
      plaintext: typed,
    });
    await sealVaultValues(w.db, w.secretStore, [w.db.prisma, w.ctx.deps.prisma]);
    expect(w.db.vaultRows().every((row) => row.ciphertext.startsWith("rkz1:"))).toBe(true);
    return w;
  }

  it("fills a typed login, read as the vault reads it", async () => {
    const w = await sealedWorld();
    const { result, gated } = await signInCall(w, signIn("typed"));
    expect(gated).toBeUndefined();
    expect(seen(w.acts)).toContain("typed-secret");
    expect(seen(result)).not.toContain(PROVIDER_FILL_FAILED);
    expect(w.provider.control.requests).toBe(0);
  });

  it("fills a provider login and finds it for the provider screens", async () => {
    const w = await sealedWorld();
    await signInCall(w);
    expect(seen(w.acts)).toContain(CANARY);
    expect((await findProviderLogin(w.store, w.scope, "bank"))?.reference.item).toBe(ITEM);
  });

  it("keeps the checks that run only before the gate", async () => {
    const w = await world({ code: false });
    await w.saveReference("bank2");
    await sealVaultValues(w.db, w.secretStore, [w.db.prisma, w.ctx.deps.prisma]);
    const refusal = async (actions: unknown[]) => (await prepare(w, { actions })).refusal;
    expect(await refusal([...signIn(), ...signIn("bank2")])).toEqual({
      error: "Fill one provider login per browser_act call.",
    });
    expect(await refusal([{ kind: "fill_code", ref: "e1", secret: "bank" }])).toEqual({
      error: NO_AUTHENTICATOR_KEY,
    });
  });

  it("reads no vault value before the gate where the deployment names no provider", async () => {
    const w = await sealedWorld();
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", "");
    const findUnique = vi.mocked(w.db.prisma.vaultCredential.findUnique);
    findUnique.mockClear();
    expect((await prepare(w, { actions: signIn() })).refusal).toBeUndefined();
    expect(findUnique).not.toHaveBeenCalled();
  });
});

describe("the fill", () => {
  let sink: ReturnType<typeof createTestSink>;
  beforeEach(() => {
    sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
  });

  it("types the provider's fields without asking, hidden from the model and the logs", async () => {
    const w = await world();
    const { result, gated } = await signInCall(w);
    expect(gated).toBeUndefined();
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

  it("checks a script against the values its run typed, and types none it could not load", async () => {
    const holds = (w: World, code: string) => secretFinder(w.secrets)({ code });
    const plain = "return tools.call({ name: 'inbox' });";
    const leak = `return "${CANARY.slice(0, 9)}" + "${CANARY.slice(9)}";`;
    const w = await world();
    // Saved in the vault but not used: its values are not here to check, and hide nothing.
    const disclose = scriptSource(() => savedSecrets(w.db.prisma, w.secretStore, w.scope));
    expect(await disclose(plain)).toBe(plain);
    await signInCall(w);
    expect(holds(w, leak)).toBe(true);
    expect(holds(w, `return "${USERNAME}";`)).toBe(true);
    expect(holds(w, plain)).toBe(false);
    const down = await world();
    await down.provider.close();
    expect(seen((await signInCall(down)).result)).toContain(PROVIDER_FILL_FAILED);
    expect(down.acts).toEqual([]);
    expect(down.secrets).toEqual([]);
  });

  it("resolves a single field through resolveLoginFill only with its tool call", async () => {
    const w = await world();
    const input = {
      prisma: w.db.prisma,
      secretStore: w.secretStore,
      scope: w.scope,
      runId: "run-1",
      name: "bank",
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

  it("asks the provider again for each site a call fills the same login on", async () => {
    const other = "https://login.bank.example.test";
    const w = await world({ alsoOn: [other] });
    const login = await findProviderLogin(w.store, w.scope, "bank");
    const fill = providerFillFor(
      w.ctx as never,
      { args: {}, executionId: "call-1", claimedEffect: false } as never,
    );
    const ask = (origin: string) =>
      fill({ name: "bank", origin, sites: [SITE, other], reference: login!.reference });
    await ask(SITE);
    await ask(SITE);
    await ask(other);
    expect(w.provider.control.fills).toBe(2);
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
    const { result } = await signInCall(w);
    expect(seen(result)).toContain(PROVIDER_FILL_FAILED);
    expect(seen(result)).toContain('"completed":0');
    expect(w.acts).toEqual([]);
    expect(seen(sink.events)).not.toContain(CANARY);
  });

  it("fails closed when the connection is gone, unpaired or no longer allowed", async () => {
    const gone = await world();
    const forget = () =>
      gone.db.prisma.secret.deleteMany({ where: { kind: "credential-provider:conn1" } });
    expect(seen((await signInCall(gone, signIn(), forget)).result)).toContain(PROVIDER_FILL_FAILED);
    const unpaired = await world();
    const revoke = () =>
      saveConnection(unpaired.store, unpaired.scope, {
        id: "conn1",
        v: 1,
        label: "Home vault",
        origin: unpaired.provider.origin,
        createdAt: "2026-11-01T00:00:00.000Z",
        revokedAt: "2026-11-06T00:00:00.000Z",
      });
    expect(seen((await signInCall(unpaired, signIn(), revoke)).result)).toContain(
      PROVIDER_FILL_FAILED,
    );
    const removed = await world();
    const unlist = () => vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", "");
    expect(seen((await signInCall(removed, signIn(), unlist)).result)).toContain(
      PROVIDER_FILL_FAILED,
    );
    for (const w of [gone, unpaired, removed]) expect(w.acts).toEqual([]);
  });

  it("fails closed when the provider does not answer in 10 seconds", {
    timeout: 20_000,
  }, async () => {
    const w = await world();
    w.provider.control.behavior = "hang";
    const { result } = await signInCall(w);
    expect(seen(result)).toContain(PROVIDER_FILL_FAILED);
    expect(w.acts).toEqual([]);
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

  it("records a refusal before the gate as a denied tool call, not a revealed credential", async () => {
    audit.record.mockClear();
    const w = await world();
    await prepare(w, { actions: signIn() }, fromHelper);
    expect(events()).toEqual([]);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "tool.call",
        outcome: "denied",
        target: expect.objectContaining({ id: "browser_act" }),
        metadata: expect.objectContaining({
          reason: "credential_provider_helper",
          stage: "prepare",
          connectionId: "conn1",
        }),
      }),
    );
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(CANARY);
  });

  it("types nothing when a purchase approval reaches the fill with the sign-in", async () => {
    const w = await world();
    const result = await handlerWith(w, {
      actions: signIn(),
      purchaseApproval: { steps: [2], site: "bank.example.test", label: "Pay", amount: "$5" },
    });
    expect(seen(result)).toContain("Sign in first");
    expect(w.provider.control.requests).toBe(0);
    expect(events()).toEqual([]);
    expect(JSON.stringify(audit.record.mock.calls)).toContain("credential_provider_with_purchase");
  });

  it("keeps only catalog items that follow the rules", () => {
    const item = {
      id: ITEM,
      title: "Bank",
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
    expect(parseProviderCatalog(JSON.stringify({ items: [item, colliding] }))).toEqual({
      items: [item],
      saves: false,
    });
    expect(() => parseProviderCatalog("{}")).toThrow();
  });
});

describe("a provider login's authenticator code", () => {
  let sink: ReturnType<typeof createTestSink>;
  beforeEach(() => {
    sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
  });

  const withCode = (name = "bank") => [
    ...signIn(name).slice(0, 2),
    { kind: "fill_code", ref: "e4", secret: name },
    { kind: "click", ref: "e3" },
  ];

  it("is listed for the bot as a saved key is, never with the key", async () => {
    const w = await world({ code: true });
    const [listed] = await listBotSecrets(w.db.prisma, w.secretStore, w.scope);
    expect(listed).toMatchObject({ name: "bank", source: "provider", authenticatorCode: true });
    const plain = await world();
    const [other] = await listBotSecrets(plain.db.prisma, plain.secretStore, plain.scope);
    expect(other).not.toHaveProperty("authenticatorCode");
  });

  it("is refused before the gate for a login whose provider makes no codes", async () => {
    const w = await world();
    expect((await prepare(w, { actions: withCode() })).refusal).toEqual({
      error: NO_AUTHENTICATOR_KEY,
    });
    expect(w.provider.control.requests).toBe(0);
  });

  it("types the provider's code without asking, hidden from the model and the logs, once per run", async () => {
    const w = await world({ code: true });
    const { result } = await signInCall(w, withCode());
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
    const again = await signInCall(w, withCode());
    expect(seen(again.result)).toContain("already typed in this run");
    expect(w.acts).toHaveLength(1);
  });

  it.each<ProviderBehavior>(["refused", "bad_signature", "wrong_item", "garbled", "expired"])(
    "fails closed and types nothing when the provider's code answer is %s",
    async (behavior) => {
      const w = await world({ code: true });
      w.provider.control.behavior = behavior;
      const { result } = await signInCall(w, [{ kind: "fill_code", ref: "e4", secret: "bank" }]);
      expect(seen(result)).toContain(PROVIDER_FILL_FAILED);
      expect(w.acts).toEqual([]);
      expect(seen(sink.events)).not.toContain(CODE);
    },
  );

  it("is stopped as a saved key is, without asking the provider", async () => {
    const w = await world({ code: true });
    for (const row of w.db.vaultRows()) row.codesStoppedAt = new Date();
    const { result } = await signInCall(w, [{ kind: "fill_code", ref: "e4", secret: "bank" }]);
    expect(seen(result)).toContain("saved key may be wrong");
    expect(w.provider.control.requests).toBe(0);
  });

  it("is resolved through resolveLoginFill only with its tool call", async () => {
    const w = await world({ code: true });
    const input = {
      prisma: w.db.prisma,
      secretStore: w.secretStore,
      scope: w.scope,
      runId: "run-1",
      name: "bank",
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
