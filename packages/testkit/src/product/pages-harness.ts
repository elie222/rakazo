import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext, AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { listPiCatalog, ScriptedAgentRuntime } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import type { ThreadSnapshot } from "@rakazo/contracts";
import { lockRows } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, vi } from "vitest";
import type { BotIntroHarness } from "../discard-bot-intro.js";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { fastTestPasswordHasher } from "../fast-password-hasher.js";
import { sessionCookieHeader } from "../index.js";
import { createModelConnectionFixtureFetch } from "../model-connection-fixture.js";
import { asSystem } from "../system-db.js";

export type App = {
  request: (input: string, init?: RequestInit) => Response | Promise<Response>;
};

export type PagesHandles = {
  app: App;
  jobs: Awaited<ReturnType<typeof createApp>>["jobs"];
  dataDir: string;
};

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
export const describePages = hasDb ? describe : describe.skip;

export const page = (heading: string) =>
  `const App = () => (\n  <Page title="${heading}">\n    <Metrics metrics={[{ value: "42", label: "Users" }]} />\n  </Page>\n);\nexport default App;\n`;

export function usePagesHarness(onReady: (handles: PagesHandles) => void) {
  let stop: (() => Promise<void>) | undefined;
  let harness: BotIntroHarness | undefined;
  let dataDir = "";
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const revisionCalls = vi.fn<(request: AgentRunRequest) => Promise<string>>();

  class PageTestRuntime extends ScriptedAgentRuntime {
    override async *run(
      request: AgentRunRequest,
      context?: Partial<AdapterContext>,
    ): AsyncIterable<AgentRuntimeEvent> {
      if (!request.runId.startsWith("page-revision:")) {
        yield* super.run(request, context);
        return;
      }
      yield { type: "done", text: await revisionCalls(request) };
    }
  }

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-pages-"));
    const { createApp } = await import("@rakazo/api/app");
    const handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      passwordHasher: fastTestPasswordHasher,
      modelConnectionFetch: createModelConnectionFixtureFetch(listPiCatalog()),
      runtime: new PageTestRuntime(),
    });
    stop = handles.stop;
    harness = handles;
    onReady({
      app: handles.app,
      jobs: handles.jobs,
      dataDir,
    });
  });

  afterAll(async () => {
    try {
      await stop?.();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  const db = () => asSystem(harness!.prisma);

  /**
   * Runs `during` while this test holds the page's row lock; `waitFor(n)` returns once n other
   * sessions are queued behind this transaction, directly or behind each other, so a race is
   * forced rather than left to timing. Waits elsewhere in the shared database never count.
   */
  async function holdingPageRow<T>(
    pageId: string,
    during: (
      waitFor: (count: number) => Promise<void>,
      tx: Parameters<Parameters<ReturnType<typeof db>["$transaction"]>[0]>[0],
    ) => Promise<T>,
  ): Promise<T> {
    return db().$transaction(
      async (tx) => {
        await lockRows(tx, { pages: pageId });
        const [held] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        const waitFor = (count: number) =>
          vi.waitFor(
            async () => {
              const [row] = await db().$queryRaw<{ waiting: number }[]>`
                WITH RECURSIVE queued(pid) AS (
                  SELECT pid FROM pg_stat_activity WHERE ${held!.pid}::int = ANY(pg_blocking_pids(pid))
                  UNION
                  SELECT a.pid FROM pg_stat_activity a JOIN queued q ON q.pid = ANY(pg_blocking_pids(a.pid))
                )
                SELECT count(*)::int AS waiting FROM queued`;
              if ((row?.waiting ?? 0) < count)
                throw new Error(`${count} writers never queued behind the held page row`);
            },
            { timeout: 20_000, interval: 25 },
          );
        return during(waitFor, tx);
      },
      { timeout: 30_000 },
    );
  }

  const lastResult = async (botId: string) => {
    const effect = await db().externalEffect.findFirst({
      where: { kind: "save_page", run: { botId } },
      orderBy: { createdAt: "desc" },
      select: { result: true },
    });
    return effect?.result as Record<string, unknown> | undefined;
  };

  async function rpc<T>(
    app: App,
    cookie: string,
    proc: string,
    body: unknown = {},
    spaceId?: string,
  ): Promise<T> {
    const res = await raw(app, cookie, proc, body, spaceId);
    const text = await res.text();
    const parsed = JSON.parse(text) as { json?: T; error?: { message?: string } };
    if (res.status >= 400 || parsed.error) {
      throw new Error(`${proc} ${res.status}: ${parsed.error?.message ?? text}`);
    }
    return discardBotIntroFromCreate(harness, cookie, proc, parsed.json as T);
  }

  async function createBot(app: App, cookie: string, name: string) {
    return rpc<{ id: string }>(app, cookie, "bots/create", {
      name,
      title: name,
      description: "tests pages",
      instructions: "",
      notifyOnFinish: true,
    });
  }

  async function sendAndWait(
    app: App,
    cookie: string,
    botId: string,
    input: { text: string },
    spaceId?: string,
  ) {
    await rpc(app, cookie, "threads/send", { botId, ...input }, spaceId);
    await vi.waitFor(
      async () => {
        const snap = await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId }, spaceId);
        if (snap.run && !["completed", "failed", "cancelled"].includes(snap.run.status))
          throw new Error("timeout waiting for the run");
      },
      { timeout: 20_000, interval: 100 },
    );
  }

  return { stamp, revisionCalls, db, holdingPageRow, lastResult, createBot, rpc, sendAndWait };
}

export async function me(app: App, cookie: string) {
  const response = await app.request("/api/auth/get-session", { headers: { cookie } });
  return ((await response.json()) as { user: { id: string } }).user;
}

export async function signup(app: App, email: string, name: string) {
  const response = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
    body: JSON.stringify({ email, password: "test-password-123", name }),
  });
  expect(response.status).toBeLessThan(400);
  return sessionCookieHeader(response);
}

export async function raw(app: App, cookie: string, proc: string, body: unknown, spaceId?: string) {
  return app.request(`/rpc/${proc}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      origin: "http://127.0.0.1:5173",
      ...(spaceId ? { "x-rakazo-space-id": spaceId } : {}),
    },
    body: JSON.stringify({ json: body }),
  });
}
