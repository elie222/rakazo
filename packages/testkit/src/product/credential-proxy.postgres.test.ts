import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { EncryptedSecretStore, FakeSandboxProvider, ScriptedAgentRuntime } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import { resolveEncryptionKey } from "@rakazo/core/node/secrets-guard";
import { runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { asSystem } from "../system-db.js";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const CREDENTIAL = "oc_agent_fakeproductcredential";
const FIRST = "oc_agent_fakefirstcredential";
const RECONNECTED = "oc_agent_fakereconnectedcredential";
const LATER = "oc_agent_fakelatercredential";
const LATEST = "oc_agent_fakelatestcredential";
const BLOCKED = "oc_agent_fakeblockedcredential";
const UNSAVED = "oc_agent_fakeunsavedcredential";
const UNDERSCORED = "oc_agent_fakeunderscoredcredential";
const RENEWED = "oc_agent_fakerenewedcredential";
const GATEWAY = "gateway.onecli.test:443";
const calls: string[] = [];
/**
 * Each approval answers the next token. A token in `ended` is refused as a session that is over,
 * and one in `paused` as a session that works again by itself.
 */
const tokens = [CREDENTIAL, FIRST, RECONNECTED, LATER, LATEST, BLOCKED, UNSAVED, RENEWED];
const ended = new Set<string>();
const paused = new Set<string>();
/** When a token's session ends, for one that does; the others never end. */
const ends = new Map<string, string>();
/** Runs once before the next approval answers, as a person changing the vault meanwhile would. */
let beforeApproval: (() => Promise<unknown>) | undefined;

/** The OneCLI API calls the adapter makes, answered as approved requests and their sessions. */
const fakeOneCli = createServer(async (request, response) => {
  const route = `${request.method} ${request.url}`;
  calls.push(route);
  const send = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (route === "POST /v2/agent-session-requests") {
    return send(201, {
      id: "request_1",
      pollToken: "fake-poll-token",
      userCode: "ABCD-EFGH",
      verificationUrl: "https://app.onecli.test/start-session",
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      interval: 1,
    });
  }
  const session = {
    id: "session_1",
    name: "Researcher",
    vault: { id: "vault_1", name: "Work" },
    expiresAt: null,
    gateway: { scheme: "https", address: GATEWAY },
  };
  if (route === "POST /v2/agent-session-requests/request_1/token") {
    const change = beforeApproval;
    beforeApproval = undefined;
    await change?.();
    return send(200, { ...session, vaultId: "vault_1", token: tokens.shift() });
  }
  if (route === "GET /v2/agent-sessions/me") {
    const token = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    if (ended.has(token)) {
      return send(401, { error: { code: "session_over", message: "This session is over." } });
    }
    if (paused.has(token)) {
      return send(401, { error: { code: "session_paused", message: "This session is paused." } });
    }
    return send(200, { ...session, expiresAt: ends.get(token) ?? null });
  }
  send(404, { error: { code: "not_found", message: "Not found" } });
});

describe.skipIf(!hasDb)("connecting a bot to a credential proxy", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let db: Awaited<ReturnType<typeof createApp>>["prisma"];
  let dataDir = "";
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  beforeAll(async () => {
    await new Promise<void>((resolve) => fakeOneCli.listen(0, "127.0.0.1", resolve));
    const { port } = fakeOneCli.address() as AddressInfo;
    // Read once, when the executor is built.
    process.env.CREDENTIAL_PROXY_PROVIDER = "onecli";
    process.env.CREDENTIAL_PROXY_BASE_URL = `http://127.0.0.1:${port}`;
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-credential-proxy-"));
    const { createApp } = await import("@rakazo/api/app");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      defaultProvider: "scripted",
      defaultModel: "scripted",
    });
    db = asSystem(handles.prisma);
  });
  afterAll(async () => {
    delete process.env.CREDENTIAL_PROXY_PROVIDER;
    delete process.env.CREDENTIAL_PROXY_BASE_URL;
    try {
      await handles?.stop();
    } finally {
      fakeOneCli.close();
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("saves the approved credential, sends shell commands through the proxy, and reconnects in place", async () => {
    let script: Array<{ name: string; args: Record<string, unknown> } | { text: string }> = [];
    const instructions: string[] = [];
    const runtime = vi
      .spyOn(ScriptedAgentRuntime.prototype, "run")
      .mockImplementation(async function* (request): AsyncIterable<AgentRuntimeEvent> {
        instructions.push(request.instructions);
        for (const [index, call] of script.entries()) {
          if ("text" in call) yield { type: "text", text: call.text };
          else yield { type: "tool", ...call, executionId: `${request.runId}:${index}` };
        }
        yield { type: "done", text: "Done" };
      });
    const execute = vi.spyOn(FakeSandboxProvider.prototype, "execute");
    const connect = { name: "connect_credential_proxy", args: {} };
    try {
      const { me, bot, thread } = await seedOwner("connect");
      // The first call starts the sign-up. Waiting is refused until the bot has shown the link
      // and code, then waits for the approval and saves it.
      script = [
        connect,
        connect,
        { text: "Open https://app.onecli.test/start-session and enter ABCD-EFGH." },
        connect,
      ];
      const first = await finishRun(me, bot.id, thread.id);
      expect(instructions[0]).not.toContain("go through OneCLI");
      const item = await db.vaultCredential.findFirstOrThrow({
        where: { userId: me.userId, name: "onecli-agent-credential" },
      });
      expect(item.auth).toEqual({ type: "command" });
      const store = new EncryptedSecretStore(resolveEncryptionKey());
      expect(await store.load(item.ciphertext, item.id)).toBe(CREDENTIAL);
      const shown = await Promise.all([
        db.message.findMany({ where: { runId: first } }),
        db.externalEffect.findMany({ where: { runId: first } }),
      ]);
      expect(JSON.stringify(shown)).toContain("ABCD-EFGH");
      expect(JSON.stringify(shown)).toContain("has not seen the link and code yet");
      expect(JSON.stringify(shown)).not.toContain(CREDENTIAL);

      // Connecting again finds it saved; each shell command goes through the proxy, set up once.
      script = [
        connect,
        { name: "shell", args: { command: "echo one" } },
        { name: "shell", args: { command: "echo two" } },
      ];
      execute.mockClear();
      // A session that ends: connecting finds it saved and says when, so the user can keep it.
      ends.set(CREDENTIAL, "2099-01-01T00:00:00.000Z");
      const second = await finishRun(me, bot.id, thread.id);
      const found = await db.externalEffect.findMany({ where: { runId: second } });
      expect(JSON.stringify(found)).toContain("is saved and OneCLI takes it");
      expect(JSON.stringify(found)).toContain("The connection ends at 2099-01-01T00:00:00.000Z");
      expect(instructions[1]).toContain("Your shell's HTTPS calls go through OneCLI");
      const requests = execute.mock.calls.map(([, request]) => request);
      const setups = requests.filter((request) => request.argv[0] === "sh");
      expect(setups).toEqual([
        expect.objectContaining({ argv: ["sh", "-c", expect.stringMatching(/^test -s /)] }),
      ]);
      const commands = requests.filter((request) =>
        request.argv.includes("rakazo-background-launch"),
      );
      expect(commands).toHaveLength(2);
      for (const command of commands) {
        expect(command.env).toMatchObject({
          ONECLI_AGENT_CREDENTIAL: CREDENTIAL,
          HTTPS_PROXY: `https://x:${CREDENTIAL}@${GATEWAY}`,
          RAKAZO_PROXY_DEFAULT_ONECLI_AGENT_TOKEN: CREDENTIAL,
        });
        // OneCLI's own settings are exported by the command's login shell, just before it.
        expect(command.argv.at(-1)).toMatch(/compgen -v[\s\S]*\necho (one|two)$/);
      }
      expect(calls.filter((call) => call === "POST /v2/agent-session-requests")).toHaveLength(1);
      // One read when connecting finds it saved, which the two commands then share.
      expect(calls.filter((call) => call === "GET /v2/agent-sessions/me")).toHaveLength(1);

      // The session ends: a command runs without the proxy and says why.
      ended.add(CREDENTIAL);
      script = [{ name: "shell", args: { command: "echo three" } }];
      const third = await finishRun(me, bot.id, thread.id);
      const told = await Promise.all([
        db.message.findMany({ where: { runId: third } }),
        db.externalEffect.findMany({ where: { runId: third } }),
      ]);
      expect(JSON.stringify(told)).toContain("Its connection may have ended");

      // Connecting again after the end replaces the saved credential in place, so the bots it is
      // limited to stay the same. A chat with command output would hold connecting for approval.
      const other = await seedOwner("reconnect");
      script = [
        connect,
        { text: "Open https://app.onecli.test/start-session and enter ABCD-EFGH." },
        connect,
      ];
      await finishRun(other.me, other.bot.id, other.thread.id);
      const saved = await db.vaultCredential.findFirstOrThrow({
        where: { userId: other.me.userId, name: "onecli-agent-credential" },
      });
      expect(await store.load(saved.ciphertext, saved.id)).toBe(FIRST);
      // Limited to this bot, as an owner may: reconnecting must keep the choice.
      const limit = { allBots: false, botIds: [other.bot.id] };
      expect(
        await rpc(other.cookie, "vault/put", {
          destination: { name: "onecli-agent-credential", origin: "", auth: { type: "command" } },
          ...limit,
        }),
      ).toMatchObject(limit);
      ended.add(FIRST);
      await finishRun(other.me, other.bot.id, other.thread.id);
      const replaced = await db.vaultCredential.findFirstOrThrow({
        where: { userId: other.me.userId, name: "onecli-agent-credential" },
      });
      expect(replaced.id).toBe(saved.id);
      expect(await store.load(replaced.ciphertext, replaced.id)).toBe(RECONNECTED);
      expect(await rpc(other.cookie, "vault/list", {})).toEqual([
        expect.objectContaining({ name: "onecli-agent-credential", ...limit }),
      ]);

      // A paused session works again by itself, so connecting keeps it and starts no new one.
      paused.add(RECONNECTED);
      const requested = calls.filter((call) => call === "POST /v2/agent-session-requests").length;
      script = [connect, { text: "OneCLI paused the connection." }];
      const pausedRun = await finishRun(other.me, other.bot.id, other.thread.id);
      const pausedEffects = await db.externalEffect.findMany({ where: { runId: pausedRun } });
      expect(JSON.stringify(pausedEffects)).toContain("OneCLI paused it");
      expect(calls.filter((call) => call === "POST /v2/agent-session-requests")).toHaveLength(
        requested,
      );
      const kept = await db.vaultCredential.findFirstOrThrow({ where: { id: saved.id } });
      expect(await store.load(kept.ciphertext, kept.id)).toBe(RECONNECTED);
      // Checking the saved session sends its value to OneCLI: the owner sees that use.
      expect(
        await db.auditEvent.findMany({
          where: { action: "credential.used", targetId: saved.id, runId: pausedRun },
          select: { metadata: true },
        }),
      ).toEqual([{ metadata: expect.objectContaining({ tool: "connect_credential_proxy" }) }]);

      // An item removed while the person approves stays removed: the new connection is not saved
      // in its place without the bots it was limited to.
      const removing = await seedOwner("changed");
      script = [
        connect,
        { text: "Open https://app.onecli.test/start-session and enter ABCD-EFGH." },
        connect,
      ];
      await finishRun(removing.me, removing.bot.id, removing.thread.id);
      const before = await db.vaultCredential.findFirstOrThrow({
        where: { userId: removing.me.userId, name: "onecli-agent-credential" },
      });
      expect(await store.load(before.ciphertext, before.id)).toBe(LATER);
      ended.add(LATER);
      beforeApproval = () => db.vaultCredential.delete({ where: { id: before.id } });
      const changedRun = await finishRun(removing.me, removing.bot.id, removing.thread.id);
      const changedEffects = await db.externalEffect.findMany({ where: { runId: changedRun } });
      expect(JSON.stringify(changedEffects)).toContain("while the user approved");
      expect(
        await db.vaultCredential.findFirst({
          where: { userId: removing.me.userId, name: "onecli-agent-credential" },
        }),
      ).toBeNull();

      // An item blocked while the person approves is refused by the vault, which keeps it as it
      // was; the bot is told the new connection was not saved and can be ended.
      const blocking = await seedOwner("blocked");
      script = [
        connect,
        { text: "Open https://app.onecli.test/start-session and enter ABCD-EFGH." },
        connect,
      ];
      await finishRun(blocking.me, blocking.bot.id, blocking.thread.id);
      const unblocked = await db.vaultCredential.findFirstOrThrow({
        where: { userId: blocking.me.userId, name: "onecli-agent-credential" },
      });
      expect(await store.load(unblocked.ciphertext, unblocked.id)).toBe(BLOCKED);
      ended.add(BLOCKED);
      beforeApproval = () =>
        db.vaultCredential.update({ where: { id: unblocked.id }, data: { policy: "off" } });
      const blockedRun = await finishRun(blocking.me, blocking.bot.id, blocking.thread.id);
      const blockedEffects = await db.externalEffect.findMany({ where: { runId: blockedRun } });
      expect(JSON.stringify(blockedEffects)).toContain("The vault refused to save");
      expect(JSON.stringify(blockedEffects)).toContain("end it in OneCLI");
      const stillBlocked = await db.vaultCredential.findFirstOrThrow({
        where: { id: unblocked.id },
      });
      expect(stillBlocked.ciphertext).toBe(unblocked.ciphertext);

      // One saved under another name with the same variable is the one shell commands use, so
      // reconnecting replaces it where it is, under its own name.
      const spelled = await seedOwner("underscored");
      await rpc(spelled.cookie, "vault/put", {
        destination: { name: "onecli_agent_credential", origin: "", auth: { type: "command" } },
        value: UNDERSCORED,
      });
      const own = await db.vaultCredential.findFirstOrThrow({
        where: { userId: spelled.me.userId, name: "onecli_agent_credential" },
      });
      ended.add(UNDERSCORED);
      await finishRun(spelled.me, spelled.bot.id, spelled.thread.id);
      const renewed = await db.vaultCredential.findMany({ where: { userId: spelled.me.userId } });
      expect(renewed.map((row) => [row.id, row.name])).toEqual([
        [own.id, "onecli_agent_credential"],
      ]);
      expect(await store.load(renewed[0]?.ciphertext ?? "", own.id)).toBe(RENEWED);

      // Another kind of item under the credential's name is never taken for it: nothing is asked.
      const taken = await seedOwner("taken");
      await rpc(taken.cookie, "vault/put", {
        destination: {
          name: "onecli-agent-credential",
          origin: "https://api.example.test",
          auth: { type: "bearer" },
        },
        value: "fake-other-key",
      });
      const asked = calls.filter((call) => call === "POST /v2/agent-session-requests").length;
      script = [connect, { text: "Another item has that name." }];
      const takenRun = await finishRun(taken.me, taken.bot.id, taken.thread.id);
      const takenEffects = await db.externalEffect.findMany({ where: { runId: takenRun } });
      expect(JSON.stringify(takenEffects)).toContain("Another kind of item is saved as");
      expect(calls.filter((call) => call === "POST /v2/agent-session-requests")).toHaveLength(
        asked,
      );

      // An API key saved where the session goes is never sent, and never replaced: the user moves it.
      const keyed = await seedOwner("keyed");
      await rpc(keyed.cookie, "vault/put", {
        destination: { name: "onecli-agent-credential", origin: "", auth: { type: "command" } },
        value: "oc_key_fakeownerkey",
      });
      const key = await db.vaultCredential.findFirstOrThrow({
        where: { userId: keyed.me.userId, name: "onecli-agent-credential" },
      });
      const keyedRun = await finishRun(keyed.me, keyed.bot.id, keyed.thread.id);
      const keyedEffects = await db.externalEffect.findMany({ where: { runId: keyedRun } });
      expect(JSON.stringify(keyedEffects)).toContain("holds a key that is not a OneCLI connection");
      expect(calls.filter((call) => call === "POST /v2/agent-session-requests")).toHaveLength(
        asked,
      );
      const keyKept = await db.vaultCredential.findFirstOrThrow({ where: { id: key.id } });
      expect(keyKept.ciphertext).toBe(key.ciphertext);
    } finally {
      runtime.mockRestore();
      execute.mockRestore();
    }
  });

  async function finishRun(
    me: { userId: string; spaceId: string },
    botId: string,
    threadId: string,
  ) {
    const task = await db.task.create({
      data: { ...me, botId, threadId, prompt: "Connect OneCLI", status: "queued" },
    });
    const run = await db.run.create({
      data: { ...me, botId, threadId, taskId: task.id, trigger: "user", status: "queued" },
    });
    await runAsSystem("background job run.continue", () =>
      handles.executor.continueRun(run.id, "test-worker"),
    );
    await vi.waitFor(
      async () => {
        expect(await db.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
          status: "completed",
          error: null,
        });
      },
      { timeout: 15_000 },
    );
    return run.id;
  }

  async function seedOwner(label: string) {
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({
        email: `credential-proxy-${label}-${stamp}@rakazo.test`,
        password: "password12",
        name: "Owner",
      }),
    });
    expect(response.status).toBeLessThan(400);
    const token = (response.headers.get("set-cookie") ?? "").match(
      /better-auth\.session_token=([^;]+)/,
    )?.[1];
    expect(token).toBeTruthy();
    const cookie = `better-auth.session_token=${token}`;
    const me = await rpc<{ userId: string; spaceId: string }>(cookie, "me");
    const bot = await rpc<{ id: string }>(cookie, "bots/create", {
      name: "Researcher",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    const thread = await db.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    return { me: { userId: me.userId, spaceId: me.spaceId }, bot, thread, cookie };
  }

  async function rpc<T>(cookie: string, procedure: string, body: unknown = {}): Promise<T> {
    const response = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173", cookie },
      body: JSON.stringify({ json: body }),
    });
    const payload = (await response.json()) as { json?: T; error?: { message?: string } };
    if (!response.ok || payload.error) {
      throw new Error(payload.error?.message ?? `${procedure} failed (${response.status})`);
    }
    return discardBotIntroFromCreate(handles, cookie, procedure, payload.json as T);
  }
});
