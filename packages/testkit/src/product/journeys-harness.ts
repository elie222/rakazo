import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ComposioConnector,
  DestinationEmulator,
  FakeComposioClient,
  listPiCatalog,
} from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import { afterAll, beforeAll, describe, vi } from "vitest";
import type { BotIntroHarness } from "../discard-bot-intro.js";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { fastTestPasswordHasher } from "../fast-password-hasher.js";
import { sessionCookieHeader } from "../index.js";
import { createModelConnectionFixtureFetch } from "../model-connection-fixture.js";
import { asSystem } from "../system-db.js";

export type App = {
  request: (input: string, init?: RequestInit) => Response | Promise<Response>;
};

export type Me = { spaceId: string; userId: string; canChooseHostComputer: boolean };

export type Bot = {
  id: string;
  spaceId: string;
  name: string;
  title: string;
  description: string;
  instructions: string;
  notifyOnFinish: boolean;
  color: string;
  pinned: boolean;
  sectionId: string | null;
  unread: boolean;
  computerMode: "team" | "dedicated";
  fleetManagement: boolean;
  parentBotId?: string | null;
};

export type Snap = {
  messages: Array<{
    id: string;
    seq: number;
    runId?: string | null;
    blocks: Array<{
      kind?: string;
      status?: string;
      answer?: string;
      text?: string;
      actions?: unknown[];
    }>;
  }>;
  run: { id: string; status: string } | null;
  activeRuns?: Array<{ id: string; status: string }>;
};

type CreateAppHandles = Awaited<ReturnType<typeof createApp>>;

export type JourneysHandles = {
  app: App;
  prisma: CreateAppHandles["prisma"];
  appPrisma: CreateAppHandles["prisma"];
  executor: CreateAppHandles["executor"];
  jobs: CreateAppHandles["jobs"];
  sandbox: CreateAppHandles["sandbox"];
  dataDir: string;
};

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
export const describeJourneys = hasDb ? describe : describe.skip;

export async function signup(app: App, email: string, name: string) {
  const res = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://127.0.0.1:5173",
    },
    body: JSON.stringify({ email, password: "password12", name }),
  });
  if (res.status >= 400) {
    throw new Error(`signup failed ${res.status}: ${await res.text()}`);
  }
  return sessionCookieHeader(res);
}

export async function raw(app: App, cookie: string, proc: string, body: unknown = {}) {
  return app.request(`/rpc/${proc}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      origin: "http://127.0.0.1:5173",
    },
    body: JSON.stringify({ json: body }),
  });
}

export async function waitForDatabase(pred: () => Promise<boolean>) {
  await vi.waitFor(
    async () => {
      if (!(await pred())) throw new Error("timeout waiting for database state");
    },
    { timeout: 10_000, interval: 25 },
  );
}

export function useJourneysHarness(onReady: (handles: JourneysHandles) => void) {
  let app: App;
  let stop: (() => Promise<void>) | undefined;
  let prisma: CreateAppHandles["prisma"];
  let botIntroHarness: BotIntroHarness | undefined;
  let dataDir = "";
  const connector = new DestinationEmulator();
  const stamp = Date.now();

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-journey-"));
    const { createApp } = await import("@rakazo/api/app");
    const handles = await createApp({
      modelConnectionFetch: createModelConnectionFixtureFetch(listPiCatalog()),
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      paymentWalletProvider: "emulator",
      composio: new ComposioConnector({ client: new FakeComposioClient() }),
      connectors: [connector],
      passwordHasher: fastTestPasswordHasher,
    });
    app = handles.app;
    stop = handles.stop;
    prisma = asSystem(handles.prisma);
    botIntroHarness = handles;
    onReady({
      app: handles.app,
      prisma,
      appPrisma: handles.prisma,
      executor: handles.executor,
      jobs: handles.jobs,
      sandbox: handles.sandbox,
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

  async function rpc<T>(
    targetApp: App,
    cookie: string,
    proc: string,
    body: unknown = {},
  ): Promise<T> {
    const res = await raw(targetApp, cookie, proc, body);
    const text = await res.text();
    let parsed: { json?: T; error?: { message?: string } };
    try {
      parsed = JSON.parse(text) as { json?: T; error?: { message?: string } };
    } catch {
      throw new Error(`${proc} ${res.status}: ${text}`);
    }
    if (res.status >= 400 || parsed.error) {
      throw new Error(`${proc} ${res.status}: ${parsed.error?.message ?? text}`);
    }
    return discardBotIntroFromCreate(botIntroHarness, cookie, proc, parsed.json as T);
  }

  /** Runs every action without a card, for journeys about something other than approvals. */
  async function runWithoutAsking(cookie: string) {
    await rpc(app, cookie, "autoReview/set", { mode: "never" });
  }

  async function sendAndWait(targetApp: App, cookie: string, botId: string, text: string) {
    const { runId } = await rpc<{ runId: string }>(targetApp, cookie, "threads/send", {
      botId,
      text,
    });
    let terminal = null as { status: string; error: string | null } | null;
    await waitForDatabase(async () => {
      terminal = await prisma.run.findUnique({
        where: { id: runId },
        select: { status: true, error: true },
      });
      return Boolean(terminal && ["completed", "failed", "cancelled"].includes(terminal.status));
    });
    if (!terminal) throw new Error(`run ${runId} was not found after completion`);
    if (terminal.status !== "completed") {
      throw new Error(
        `run ${runId} ended ${terminal.status}: ${terminal.error ?? "unknown error"}`,
      );
    }
    return {
      ...(await rpc<Snap>(targetApp, cookie, "threads/get", { botId })),
      run: { id: runId, status: terminal.status },
    };
  }

  /** A run lets go of its computer a moment after its row turns terminal. */
  async function waitForComputerRelease(botId: string) {
    await waitForDatabase(
      async () =>
        (await prisma.computerExecutionLease.count({
          where: { botId, expiresAt: { gt: new Date() } },
        })) === 0,
    );
  }

  async function sendGroupAndWait(
    targetApp: App,
    cookie: string,
    groupId: string,
    text: string,
    waitForBotId?: string,
  ) {
    const { runIds, runId } = await rpc<{ runId: string; runIds?: string[] }>(
      targetApp,
      cookie,
      "threads/send",
      {
        groupId,
        text,
      },
    );
    let targets = runIds ?? [runId];
    if (waitForBotId) {
      const runs = await prisma.run.findMany({
        where: { id: { in: targets }, botId: waitForBotId },
        select: { id: true },
      });
      targets = runs.map((run) => run.id);
      if (targets.length === 0) {
        throw new Error(`no run scheduled for bot ${waitForBotId}`);
      }
    }
    for (const targetRunId of targets) {
      let terminal = null as { status: string; error: string | null } | null;
      await waitForDatabase(async () => {
        terminal = await prisma.run.findUnique({
          where: { id: targetRunId },
          select: { status: true, error: true },
        });
        return Boolean(terminal && ["completed", "failed", "cancelled"].includes(terminal.status));
      });
      if (!terminal) throw new Error(`run ${targetRunId} was not found after completion`);
      if (terminal.status !== "completed") {
        throw new Error(
          `run ${targetRunId} ended ${terminal.status}: ${terminal.error ?? "unknown error"}`,
        );
      }
    }
    return rpc<Snap>(targetApp, cookie, "threads/get", { groupId });
  }

  async function waitFor(
    targetApp: App,
    cookie: string,
    botId: string,
    pred: (snap: Snap) => boolean,
  ) {
    return vi.waitFor(
      async () => {
        const last = await rpc<Snap>(targetApp, cookie, "threads/get", { botId });
        if (pred(last)) return last;
        throw new Error(`timeout waiting for thread: ${JSON.stringify(last)}`);
      },
      { timeout: 20_000, interval: 100 },
    );
  }

  async function answerPendingApproval(
    targetApp: App,
    cookie: string,
    botId: string,
    runId: string,
    answer: "allow" | "always" | "deny",
    current?: Snap,
  ) {
    const waiting =
      current ??
      (await waitFor(
        targetApp,
        cookie,
        botId,
        (snap) => snap.run?.id === runId && snap.run.status === "waiting_input",
      ));
    const message = [...waiting.messages]
      .reverse()
      .find(
        (candidate) =>
          candidate.runId === runId &&
          candidate.blocks.some(
            (block) =>
              typeof block === "object" &&
              block !== null &&
              "kind" in block &&
              block.kind === "ask" &&
              "approvalEffectId" in block &&
              typeof block.approvalEffectId === "string" &&
              "actions" in block &&
              Array.isArray(block.actions),
          ),
      );
    if (!message) throw new Error(`run ${runId} did not expose an approval card`);
    await rpc(targetApp, cookie, "threads/answer", {
      botId,
      runId,
      messageId: message.id,
      answer,
    });
  }

  return {
    connector,
    stamp,
    rpc,
    runWithoutAsking,
    sendAndWait,
    waitForComputerRelease,
    sendGroupAndWait,
    waitFor,
    answerPendingApproval,
  };
}
