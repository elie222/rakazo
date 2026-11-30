import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext, AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import { listPiCatalog, ScriptedAgentRuntime } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import { deferred } from "@rakazo/core/test-async";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Helpers from "../../../adapters/src/tasks/background-helpers.js";
import type { BotIntroHarness } from "../discard-bot-intro.js";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import { createModelConnectionFixtureFetch } from "../model-connection-fixture.js";
import { asSystem } from "../system-db.js";

type App = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };
type Status = Awaited<ReturnType<typeof Helpers.listBackgroundHelpers>>;
type Started = Awaited<ReturnType<typeof Helpers.startBackgroundHelper>>;

process.env.WAKEUP_DRIVER = "memory";
process.env.SANDBOX_PROVIDER = "fake";
process.env.AGENT_RUNTIME = "scripted";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
let harness: BotIntroHarness | undefined;

// What the real tools returned, by the run that called them: exactly what a model would read.
const statusReads = new Map<string, Status[]>();
const starts = new Map<string, Started[]>();
vi.mock("../../../adapters/src/tasks/background-helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Helpers>();
  return {
    ...actual,
    listBackgroundHelpers: async (...args: Parameters<typeof actual.listBackgroundHelpers>) => {
      const result = await actual.listBackgroundHelpers(...args);
      const runId = args[0].run.id;
      statusReads.set(runId, [...(statusReads.get(runId) ?? []), result]);
      return result;
    },
    startBackgroundHelper: async (...args: Parameters<typeof actual.startBackgroundHelper>) => {
      const result = await actual.startBackgroundHelper(...args);
      starts.set(args[0].runId, [...(starts.get(args[0].runId) ?? []), result]);
      return result;
    },
  };
});

const SUPERVISE = "Supervise the reading list";
const DRAFTS = ["book-1", "book-2", "book-3", "book-4", "book-5"];
const CAPACITY = 4;
const ACTIVE = new Set(["accepted", "running", "resuming", "unknown", "waiting_on_user"]);

/** Ends a worker's assignment when the test says so. */
const finish = new Map<string, ReturnType<typeof deferred<void>>>();
const release = (key: string) => gate(key).resolve();
function gate(key: string) {
  let entry = finish.get(key);
  if (!entry) {
    entry = deferred<void>();
    finish.set(key, entry);
  }
  return entry;
}
const workerAttempts = new Map<string, number>();
/** Keys a supervisor run asks for again although they are already out, as a confused model would. */
let askAgain: string[] = [];
/** Lets overlapping supervisor runs all read status before any of them dispatches. */
let barrier: { expected: number; arrived: number; open: ReturnType<typeof deferred<void>> } | null =
  null;

const assignmentOf = (prompt: string) => /ASSIGNMENT (\S+)/.exec(prompt)?.[1];

/**
 * The supervisor's policy, as a model would apply its routine's instructions: read status, send each
 * finished draft to a different subagent for review, restart only failed work, then fill
 * free capacity with the next draft. Accepted, running, resuming and unknown work is left alone.
 */
function plan(status: Status) {
  const latest = new Map<string, Status["subagents"][number]>();
  for (const helper of status.subagents)
    if (helper.key && !latest.has(helper.key)) latest.set(helper.key, helper);
  let free = CAPACITY - [...latest.values()].filter((helper) => ACTIVE.has(helper.state)).length;
  const startable = (key: string) => {
    const state = latest.get(key)?.state;
    return state === undefined || state === "failed";
  };
  const next: { key: string; name: string; task: string }[] = [];
  for (const draft of DRAFTS) {
    const done = latest.get(draft);
    if (free > 0 && done?.state === "finished" && startable(`review:${draft}`)) {
      next.push({
        key: `review:${draft}`,
        name: "reviewer",
        task: `ASSIGNMENT review:${draft} Review independently:\n${done.result}`,
      });
      free--;
    }
  }
  for (const draft of DRAFTS) {
    if (free > 0 && startable(draft)) {
      next.push({ key: draft, name: "drafter", task: `ASSIGNMENT ${draft} Draft the notes.` });
      free--;
    }
  }
  return next;
}

class SupervisionRuntime extends ScriptedAgentRuntime {
  private readonly controllers = new Map<string, AbortController>();

  override async abort(runId: string): Promise<void> {
    this.controllers.get(runId)?.abort();
    await super.abort(runId);
  }

  override async *run(
    request: AgentRunRequest,
    context?: Partial<AdapterContext>,
  ): AsyncIterable<AgentRuntimeEvent> {
    const key = assignmentOf(request.prompt);
    if (request.prompt.includes(SUPERVISE) && !key) {
      yield* this.supervise(request);
      return;
    }
    if (!key) {
      yield* super.run(request, context);
      return;
    }
    const controller = new AbortController();
    this.controllers.set(request.runId, controller);
    context?.signal?.addEventListener("abort", () => controller.abort());
    try {
      const attempt = (workerAttempts.get(request.runId) ?? 0) + 1;
      workerAttempts.set(request.runId, attempt);
      yield { type: "progress", text: `working on ${key}`, activity: true };
      const stopped = new Promise<"stopped">((resolve) =>
        controller.signal.addEventListener("abort", () => resolve("stopped")),
      );
      // A worker whose lease is taken away is stopped; the next worker to claim the run finishes.
      const done = gate(key).promise.then(() => "done" as const);
      if ((await Promise.race([done, stopped])) === "stopped") {
        yield { type: "done", text: "stopped" };
        return;
      }
      const text = key.startsWith("review:")
        ? `${key}: approved`
        : `draft of ${key} (worker attempt ${attempt})`;
      yield { type: "text", text };
      yield { type: "done", text };
    } finally {
      this.controllers.delete(request.runId);
    }
  }

  private async *supervise(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
    let seq = 0;
    const call = (name: string, args: Record<string, unknown>): AgentRuntimeEvent => ({
      type: "tool",
      name,
      args,
      executionId: `${request.runId}:${name}:${seq++}`,
    });
    yield call("subagent_status", {});
    const status = statusReads.get(request.runId)?.at(-1);
    if (!status) throw new Error("subagent_status returned nothing to this run");
    if (barrier) {
      barrier.arrived++;
      if (barrier.arrived >= barrier.expected) barrier.open.resolve();
      await barrier.open.promise;
    }
    for (const assignment of plan(status)) yield call("run_subagent", assignment);
    for (const again of askAgain)
      yield call("run_subagent", {
        key: again,
        name: "drafter",
        task: `ASSIGNMENT ${again} Draft the notes.`,
      });
    yield { type: "done", text: "supervised" };
  }
}

(hasDb ? describe : describe.skip)("a scheduled routine supervising delegated work", () => {
  let app: App;
  let stop: () => Promise<void>;
  let jobs: Awaited<ReturnType<typeof createApp>>["jobs"];
  const dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-routine-supervision-"));

  beforeAll(async () => {
    const { createApp } = await import("@rakazo/api/app");
    const handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      modelConnectionFetch: createModelConnectionFixtureFetch(listPiCatalog()),
      runtime: new SupervisionRuntime(),
    });
    app = handles.app;
    stop = handles.stop;
    jobs = handles.jobs;
    harness = handles;
  });

  afterAll(async () => {
    for (const entry of finish.values()) entry.resolve();
    await stop?.();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const db = () => asSystem(harness!.prisma);
  const waitFor = <T>(check: () => Promise<T>) =>
    vi.waitFor(check, { interval: 100, timeout: 20_000 });

  it("starts four, reviews a finished draft elsewhere, refills, and resumes a crashed worker once", async () => {
    const cookie = await signup(app, `supervise-${Date.now()}@rakazo.test`);
    const bot = await rpc<{ id: string }>(app, cookie, "bots/create", {
      name: "Librarian",
      title: "Librarian",
      description: "keeps the reading notes",
      instructions: "",
      notifyOnFinish: false,
    });
    const routine = await rpc<{ id: string }>(app, cookie, "routines/create", {
      botId: bot.id,
      name: "Reading list",
      prompt: `${SUPERVISE}: draft notes for each book, have a different subagent review each draft.`,
      crons: ["*/5 * * * *"],
      timezone: "UTC",
      notify: false,
      active: true,
    });
    const seen = new Set<string>();
    const helpers = () =>
      db().run.findMany({
        where: { botId: bot.id, trigger: "helper" },
        orderBy: { createdAt: "asc" },
        select: { id: true, threadId: true, status: true, clientNonce: true },
      });
    const helperFor = async (key: string) => {
      const found = (await helpers()).filter((run) =>
        run.clientNonce?.includes(`:${encodeURIComponent(key)}:`),
      );
      return found;
    };
    /** A scheduled tick: the wakeup job the scheduler enqueues, delivered twice as a retry would. */
    const tick = async () => {
      const dueAt = new Date(Date.now() - 1_000);
      await db().routine.update({ where: { id: routine.id }, data: { nextRunAt: dueAt } });
      const wakeup = {
        name: "routine.wakeup" as const,
        payload: { routineId: routine.id, scheduledFor: dueAt.toISOString() },
      };
      await jobs.enqueue(wakeup);
      await jobs.enqueue(wakeup);
      return settledRoutineRun();
    };
    const settledRoutineRun = () =>
      waitFor(async () => {
        const run = await db().run.findFirst({
          where: {
            routineId: routine.id,
            clientNonce: { startsWith: "routine-timer:" },
            status: { in: ["completed", "failed", "cancelled"] },
            id: { notIn: [...seen] },
          },
          select: { id: true, status: true },
        });
        if (!run) throw new Error("the routine has not finished a run");
        seen.add(run.id);
        expect(run.status).toBe("completed");
        return run.id;
      });
    const stateOf = (status: Status, key: string) =>
      status.subagents.find((helper) => helper.key === key)?.state;

    // 1. One scheduled tick starts four assignments at once; the fifth waits for capacity.
    const first = await tick();
    expect(statusReads.get(first)?.[0]?.subagents).toEqual([]);
    expect(starts.get(first)?.map((result) => "key" in result && result.key)).toEqual(
      DRAFTS.slice(0, 4),
    );
    await waitFor(async () => {
      const running = (await helpers()).filter((run) => run.status === "running");
      expect(running).toHaveLength(4);
    });
    expect(await db().run.count({ where: { routineId: routine.id } })).toBe(1);

    // 2. A later tick sees them working, starts nothing, and a repeated request is refused.
    askAgain = ["book-1"];
    const second = await tick();
    askAgain = [];
    const working = statusReads.get(second)![0]!;
    for (const key of DRAFTS.slice(0, 4)) expect(stateOf(working, key)).toBe("running");
    expect(starts.get(second)).toEqual([
      expect.objectContaining({ duplicate: true, key: "book-1", state: "running" }),
    ]);
    expect(await helpers()).toHaveLength(4);

    // 3. A finished draft is reported to the routine, not answered in the chat...
    release("book-1");
    const [drafter] = await helperFor("book-1");
    await waitFor(async () => {
      const run = await db().run.findUniqueOrThrow({ where: { id: drafter!.id } });
      expect(run.status).toBe("completed");
      expect(run.botOutcomeReturnedAt).not.toBeNull();
    });
    expect(await db().run.count({ where: { botId: bot.id, trigger: "helper_result" } })).toBe(0);
    // ...and the next tick sends it to a different worker for review, using the freed slot.
    const third = await tick();
    const afterDraft = statusReads.get(third)![0]!;
    expect(afterDraft.subagents.find((helper) => helper.key === "book-1")).toMatchObject({
      state: "finished",
      result: "draft of book-1 (worker attempt 1)",
    });
    expect(starts.get(third)?.map((result) => "key" in result && result.key)).toEqual([
      "review:book-1",
    ]);
    const [reviewer] = await helperFor("review:book-1");
    expect(reviewer!.id).not.toBe(drafter!.id);
    expect(reviewer!.threadId).not.toBe(drafter!.threadId);
    const { taskId } = await db().run.findUniqueOrThrow({
      where: { id: reviewer!.id },
      select: { taskId: true },
    });
    const reviewTask = await db().task.findUniqueOrThrow({
      where: { id: taskId },
      select: { prompt: true },
    });
    expect(reviewTask.prompt).toContain("draft of book-1");

    // 4. A worker dies mid-assignment: its lease is left to expire, as after a crash.
    const [crashed] = await helperFor("book-2");
    await waitFor(async () => expect(workerAttempts.get(crashed!.id)).toBe(1));
    await db().run.update({
      where: { id: crashed!.id },
      data: { leaseOwner: "crashed-worker", leaseExpiresAt: new Date(Date.now() - 1_000) },
    });
    // The tick during the outage cannot tell whether it still works, and does not start it again.
    askAgain = ["book-2"];
    const fourth = await tick();
    askAgain = [];
    expect(stateOf(statusReads.get(fourth)![0]!, "book-2")).toBe("unknown");
    expect(starts.get(fourth)).toEqual([
      expect.objectContaining({ duplicate: true, key: "book-2", state: "unknown" }),
    ]);
    expect(await helperFor("book-2")).toHaveLength(1);

    // Recovery claims the same run again, as the job reconciler does for an expired lease.
    await jobs.enqueue(runContinueJob(crashed!.id));
    await waitFor(async () => expect(workerAttempts.get(crashed!.id)).toBe(2));
    release("book-2");
    release("review:book-1");
    release("book-3");
    await waitFor(async () => {
      for (const key of ["book-2", "review:book-1", "book-3"]) {
        const [run] = await helperFor(key);
        expect(run!.status).toBe("completed");
      }
    });
    const resumed = await db().run.findUniqueOrThrow({
      where: { id: crashed!.id },
      select: { status: true, _count: { select: { attempts: true } } },
    });
    expect(resumed).toMatchObject({ status: "completed", _count: { attempts: 2 } });

    // 5. Two supervisor runs overlap (the schedule and Run now): each assignment starts once.
    barrier = { expected: 2, arrived: 0, open: deferred<void>() };
    const overlapping = Promise.all([
      tick(),
      rpc<{ runId: string }>(app, cookie, "routines/testRun", { routineId: routine.id }),
    ]);
    const [scheduled, manual] = await overlapping;
    await waitFor(async () => {
      const run = await db().run.findUniqueOrThrow({ where: { id: manual.runId } });
      expect(run.status).toBe("completed");
    });
    barrier = null;
    for (const run of [scheduled, manual.runId]) {
      const read = statusReads.get(run)![0]!;
      expect(stateOf(read, "book-2")).toBe("finished");
      expect(read.subagents.find((helper) => helper.key === "book-2")).toMatchObject({
        result: "draft of book-2 (worker attempt 2)",
        workerAttempts: 2,
      });
    }
    for (const key of ["review:book-2", "review:book-3", "book-5"])
      expect(await helperFor(key)).toHaveLength(1);
    const outcomes = [...(starts.get(scheduled) ?? []), ...(starts.get(manual.runId) ?? [])];
    expect(outcomes.filter((result) => "duplicate" in result && result.duplicate)).toHaveLength(3);
    // Nobody typed anything: every run here was started by the schedule, Run now, or recovery.
    expect(await db().message.count({ where: { thread: { botId: bot.id }, role: "user" } })).toBe(
      0,
    );
  }, 120_000);
});

async function signup(app: App, email: string) {
  const response = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
    body: JSON.stringify({ email, password: "test-password-123", name: "Owner" }),
  });
  expect(response.status).toBeLessThan(400);
  return sessionCookieHeader(response);
}

async function rpc<T>(app: App, cookie: string, proc: string, body: unknown): Promise<T> {
  const res = await app.request(`/rpc/${proc}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:5173" },
    body: JSON.stringify({ json: body }),
  });
  const parsed = JSON.parse(await res.text()) as { json?: T; error?: { message?: string } };
  if (res.status >= 400 || parsed.error) throw new Error(`${proc}: ${parsed.error?.message}`);
  return discardBotIntroFromCreate(harness, cookie, proc, parsed.json as T);
}
