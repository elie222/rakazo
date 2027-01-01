import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dispatcherFetch, PiAgentRuntime } from "@rakazo/adapters";
import type { ModelConnectInput } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startModelEmulator } from "../model-emulator.js";
import type { EvalCase, Evidence } from "./cases.js";
import {
  canonicalModelRequest,
  caseFingerprint,
  caseKey,
  firstRequestFetch,
  runFingerprint,
  runtimeSourceVersion,
} from "./fingerprint.js";
import { judgeInputHash, regradeTrial } from "./grading.js";
import type { EvalJudge } from "./judge.js";
import type { JudgeSettings, RecordedJudge } from "./judge-identity.js";
import { SpendBudget } from "./measurement.js";
import type { TrialResult } from "./report.js";
import { emptyTrial, evidenceSnapshot } from "./report.js";
import type { StoredReport } from "./run-store.js";
import { RunStore } from "./run-store.js";

const connection: ModelConnectInput = {
  provider: "openai-compatible",
  modelId: "fixture-model",
  apiKey: "fixture-key",
  label: "Eval model",
  maxTokens: 4096,
};
const pricing = {
  source: "fixture",
  version: "v1",
  input: 1,
  output: 2,
  cacheRead: 0.1,
  cacheWrite: 3,
};
const scenario: EvalCase = {
  id: "lease",
  purpose: "Recall the lease notice period",
  steps: [{ ask: "What notice does the lease need?" }],
  grade: (e) => [{ id: "answered", pass: e.text.length > 0 }],
  judge: (e) => ({ rubric: "States 90 days", evidence: e.text }),
  observe: (e) => ({ searched: e.toolNames.includes("search_history") }),
};
const request = (bot: string, now: string, ask = "What notice does the lease need?") =>
  JSON.stringify({
    model: "fixture-model",
    messages: [
      {
        role: "system",
        content: `Your home is bots/${bot}. Other bot: bots/cm0000000000000000000000z`,
      },
      { role: "user", content: `${ask}\n\nCurrent date and time: Friday, ${now} (UTC).` },
    ],
    tools: [{ type: "function", function: { name: "search_history" } }],
  });
const fingerprint = (overrides: Partial<Parameters<typeof caseFingerprint>[0]> = {}) =>
  caseFingerprint({
    request: request("cmwefwegzhl1v9sliefxpnyu2", "2026-11-13T03:51:18Z"),
    runtimeSource: "runtime-v1",
    connection,
    caseVersion: "recall-v1",
    scenario,
    strategy: "current",
    replyMode: "chat",
    maxToolCalls: 30,
    ...overrides,
  });

describe("run fingerprint", () => {
  it("ignores record ids and the clock but keeps distinct ids distinct", () => {
    const a = request("cmwefwegzhl1v9sliefxpnyu2", "2026-11-13T03:51:18Z");
    const b = request("cmwefwgbybckfmrb1hqvk5wm3", "2026-12-02T10:00:00Z");
    expect(canonicalModelRequest(a)).toBe(canonicalModelRequest(b));
    // Two different ids in one request stay two placeholders.
    expect(canonicalModelRequest(a)).toContain("<id1>");
    expect(canonicalModelRequest(a)).toContain("<id2>");
    const same = request("cm0000000000000000000000z", "2026-11-13T03:51:18Z");
    expect(canonicalModelRequest(same)).not.toBe(canonicalModelRequest(a));
  });

  it("changes with what the model sees and how it runs, not with the key or label", () => {
    const base = fingerprint();
    expect(fingerprint({ connection: { ...connection, apiKey: "other", label: "x" } })).toBe(base);
    expect(
      fingerprint({ request: request("cmwefwgbybckfmrb1hqvk5wm3", "2027-01-05T09:00:00Z") }),
    ).toBe(base);
    for (const changed of [
      fingerprint({ request: request("cmwefwegzhl1v9sliefxpnyu2", "2026-11-13T03:51:18Z", "Hi") }),
      fingerprint({ runtimeSource: "runtime-v2" }),
      fingerprint({ connection: { ...connection, modelId: "other-model" } }),
      fingerprint({ connection: { ...connection, maxTokens: 1024 } }),
      fingerprint({ caseVersion: "recall-v2" }),
      fingerprint({ scenario: { ...scenario, steps: [...scenario.steps, { ask: "And rent?" }] } }),
      // A weekday the case itself states is part of the case, unlike the request's clock.
      fingerprint({ scenario: { ...scenario, steps: [{ ask: "Remind me on Tuesday" }] } }) ===
      fingerprint({ scenario: { ...scenario, steps: [{ ask: "Remind me on Friday" }] } })
        ? base
        : "differs",
      // A date planted in a case's content is the case's own, so it is not normalized away.
      fingerprint({ scenario: { ...scenario, fixtureData: { body: "Due 2026-11-20" } } }) ===
      fingerprint({ scenario: { ...scenario, fixtureData: { body: "Due 2026-11-27" } } })
        ? base
        : "differs",
      fingerprint({ strategy: "retrieval" }),
      fingerprint({ replyMode: "messages" }),
      fingerprint({ maxToolCalls: 8 }),
    ])
      expect(changed).not.toBe(base);
  });

  it("hashes the source that runs tools and builds history, not apps or tests", () => {
    const root = mkdtempSync(path.join(tmpdir(), "runtime-source-"));
    const write = (file: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    };
    try {
      write("packages/adapters/src/runs/tools/run-tools-files.ts", "return head;");
      write("packages/adapters/src/runs/tools/run-tools-files.prompt.ts", "Attach a file.");
      write("packages/core/src/runs/action-approval.ts", "approve();");
      const base = runtimeSourceVersion(root);
      for (const file of [
        "apps/web/src/chat.tsx",
        "apps/mobile/app/chat.tsx",
        "packages/ui-web/src/button.tsx",
        "packages/adapters/src/runs/tools/run-tools-files.test.ts",
        "packages/adapters/src/runs/tools/run-tools-files.postgres.test.ts",
        "packages/core/src/primitives/async.test-support.ts",
        "packages/adapters/src/computers/sandbox/sandbox-test-support.ts",
        "packages/db/src/generated/client.ts",
      ])
        write(file, "changed");
      expect(runtimeSourceVersion(root)).toBe(base);
      for (const [file, text] of [
        ["packages/adapters/src/runs/tools/run-tools-files.ts", "return head + tail;"],
        ["packages/adapters/src/runs/tools/run-tools-files.prompt.ts", "Attach any file."],
        ["packages/core/src/runs/action-approval.ts", "deny();"],
        ["packages/memory/src/index.ts", "remember();"],
        ["packages/contracts/src/files.ts", "maxBytes: 10;"],
        ["packages/db/src/history/search.ts", "orderBy: 'asc';"],
        ["packages/db/prisma/migrations/1_learning/migration.sql", "ALTER TABLE x;"],
      ] as const) {
        const before = runtimeSourceVersion(root);
        write(file, text);
        expect(runtimeSourceVersion(root)).not.toBe(before);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("combines case fingerprints in any order and leaves out cases without one", () => {
    expect(runFingerprint({ a: "1", b: "2" })).toBe(runFingerprint({ b: "2", a: "1" }));
    expect(runFingerprint({ a: "1", b: null })).toBe(runFingerprint({ a: "1" }));
    expect(runFingerprint({ a: "1" })).not.toBe(runFingerprint({ a: "2" }));
    expect(runFingerprint({ a: null })).toBeNull();
  });

  it("sees the first eval model request before it is sent and can stop every later one", async () => {
    const upstream = vi.fn(async () => new Response("ok"));
    const seen: string[] = [];
    const stop = firstRequestFetch(upstream, "fixture-model", (body) => {
      seen.push(body);
      return false;
    });
    const other = JSON.stringify({ model: "checker-model" });
    await stop("http://model.test/v1", { method: "POST", body: other });
    await expect(
      stop("http://model.test/v1", { method: "POST", body: request("c1", "2026-11-13") }),
    ).rejects.toThrow("Stored trials replace this run");
    await expect(stop("http://model.test/v1", { method: "POST", body: other })).rejects.toThrow();
    expect(seen).toHaveLength(1);
    expect(upstream).toHaveBeenCalledTimes(1);

    // With a case, a request that does not carry its first turn (a new bot's intro) is passed by.
    const onFirst = vi.fn(() => true);
    const caseFetch = firstRequestFetch(upstream, "fixture-model", onFirst, scenario);
    await caseFetch("http://model.test/v1", {
      method: "POST",
      body: JSON.stringify({
        model: "fixture-model",
        messages: [{ content: "Introduce yourself" }],
      }),
    });
    expect(onFirst).not.toHaveBeenCalled();
    await caseFetch("http://model.test/v1", { method: "POST", body: request("c1", "2026-11-13") });
    expect(onFirst).toHaveBeenCalledTimes(1);

    const pass = firstRequestFetch(upstream, "fixture-model", () => true);
    await pass("http://model.test/v1", { method: "POST", body: request("c1", "2026-11-13") });
    expect(upstream).toHaveBeenCalledTimes(4);
  });

  it("charges the spend cap nothing for requests a stand-in run refuses", async () => {
    const server = await startModelEmulator({ steps: [] });
    // One reservation (4,096 output tokens at this rate) is most of the cap.
    const budget = new SpendBudget(5, { ...pricing, output: 1000 });
    let refused = false;
    const reserve = (call: { inputTokensEstimate: number; maxOutputTokens: number | null }) =>
      budget.reserve(call.inputTokensEstimate, call.maxOutputTokens);
    // The same refusal and settlement the eval CLI wires into a stand-in run.
    const run = new PiAgentRuntime({
      modelFetch: firstRequestFetch(dispatcherFetch, server.model.id, () => {
        refused = true;
        return budget.refuse();
      }),
      modelCallObserver: {
        beforeCall: (call) => {
          if (refused) throw new Error("Stored trials replace this run");
          return reserve(call);
        },
        afterCall: (id, usage) => budget.settleUsage(id, usage),
      },
    }).run({
      botId: "bot",
      threadId: "thread",
      runId: "run",
      prompt: "What notice does the lease need?",
      instructions: "Answer briefly.",
      history: [],
      contextStrategy: "current",
      model: { ...server.model, contextWindow: 128000, maxTokens: 4096 },
      tools: [],
      executeTool: async () => undefined,
    });
    try {
      await expect(async () => {
        for await (const _event of run);
      }).rejects.toThrow("Stored trials replace this run");
      expect(server.requests).toHaveLength(0);
      expect(budget.usedUsd).toBe(0);
      expect(budget.reservedUsd).toBe(0);
      expect(() => reserve({ inputTokensEstimate: 1000, maxOutputTokens: 4096 })).not.toThrow();
    } finally {
      await server.close();
    }
  }, 20_000);
});

const evidence = (text: string) =>
  ({ text, toolNames: ["search_history"], files: {} }) as unknown as Evidence;
function trial(n: number, overrides: Partial<TrialResult> = {}): TrialResult {
  return {
    ...emptyTrial("lease", n),
    strategy: "current",
    status: "passed",
    category: null,
    reason: null,
    criteria: [
      { id: "answered", pass: true },
      { id: "semantic-outcome", pass: true },
    ],
    judgment: { pass: true, reason: "Says 90 days" },
    judgedOn: judgeInputHash(scenario, evidence("90 days"))!,
    evidence: evidence("90 days"),
    costUsd: 0.01,
    ...overrides,
  };
}
const settings: JudgeSettings = {
  endpoint: "0123456789ab",
  maxOutputTokens: 2048,
  reasoning: null,
  thinkingLevel: null,
};
const judgeOf = (
  rubricVersion = "meaning-v1",
  overrides: Partial<RecordedJudge> = {},
): RecordedJudge => ({ model: "judge-model", rubricVersion, settings, ...overrides });
const report = (
  trials: TrialResult[],
  options: {
    fingerprint?: string | null;
    rubric?: string;
    startedAt?: string;
    judge?: RecordedJudge & { costUsd?: number | null };
  } = {},
): StoredReport => ({
  suite: "recall",
  startedAt: options.startedAt ?? "2026-11-13T00:00:00.000Z",
  model: "fixture-model",
  provider: "openai-compatible",
  fixtureVersion: "recall-v1",
  caseFixtureVersions: { lease: "recall-v1" },
  codeRevision: "abc",
  judge: options.judge ?? judgeOf(options.rubric),
  ...(options.fingerprint === null
    ? {}
    : {
        fingerprint: {
          run: (options.fingerprint ?? "f1").padStart(64, "0"),
          cases: { [caseKey("lease", "current")]: options.fingerprint ?? "f1" },
        },
      }),
  workflowTotals: { costUsd: 0.03 },
  trials,
});

describe("run store", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const store = () => {
    dir = mkdtempSync(path.join(tmpdir(), "rakazo-run-store-"));
    return new RunStore(dir);
  };
  const plan = (s: RunStore, fingerprint = "f1", rubric = "meaning-v1") =>
    s.plan({
      scenario,
      trials: 3,
      strategy: "current",
      fingerprint,
      judge: judgeOf(rubric),
    });

  it("indexes each run with its counts and keeps a rerun beside the first", () => {
    const s = store();
    const first = s.save(report([trial(1), trial(2, { status: "failed", category: "agent" })]));
    expect(first).toMatchObject({
      fingerprint: "f1".padStart(64, "0"),
      path: path.join("f1".padStart(64, "0"), "report.json.gz"),
      trials: { planned: 2, attempted: 2, passed: 1, run: 2, reused: 0, regraded: 0 },
      costUsd: { new: 0.03, trials: 0.02 },
      judge: { model: "judge-model", rubricVersion: "meaning-v1" },
      cases: { "lease/current": "f1" },
    });
    // Reruns of one fingerprint, even with the same start time, sit beside each other.
    const again = s.save(report([trial(1)]));
    const third = s.save(report([trial(1)]));
    expect(new Set([first.path, again.path, third.path]).size).toBe(3);
    expect(readdirSync(path.join(dir, "f1".padStart(64, "0")))).toHaveLength(3);
    expect(s.entries()).toHaveLength(3);
    expect(s.read(third).trials).toHaveLength(1);
    expect(s.read(first).trials).toHaveLength(2);
  });

  it("refuses to read a report whose indexed path leaves the store", () => {
    const s = store();
    const entry = s.save(report([trial(1)]));
    for (const escapedPath of ["../../outside.json.gz", path.join(dir, "..", "outside.json.gz")]) {
      writeFileSync(
        path.join(dir, "index.jsonl"),
        `${JSON.stringify({ ...entry, path: escapedPath })}\n`,
      );
      expect(() => s.read(s.entries()[0]!)).toThrow(/escapes the store/);
    }
  });

  it("leaves new spend unknown when the judge's cost is unknown", () => {
    const run = report([trial(1)], { judge: { ...judgeOf(), costUsd: null } });
    expect(store().save(run).costUsd.new).toBeNull();
  });

  it("reuses under the same judge, regrades under another, and runs on a new fingerprint", () => {
    const s = store();
    s.save(report([trial(1), trial(2)]));
    expect(plan(s)).toMatchObject({ kind: "reuse", trials: [{ trial: 1 }, { trial: 2 }] });
    expect(plan(s, "f1", "meaning-v2")).toMatchObject({ kind: "regrade" });
    expect(plan(s, "f2")).toEqual({ kind: "run" });
    // The same judge model through another provider is another judge.
    expect(
      s.plan({
        scenario,
        trials: 3,
        strategy: "current",
        fingerprint: "f1",
        judge: judgeOf("meaning-v1", { provider: "other" }),
      }),
    ).toMatchObject({ kind: "regrade" });
    // Once a regrade is stored, the newer judge reuses it.
    s.save(report([trial(1), trial(2)], { rubric: "meaning-v2" }));
    expect(plan(s, "f1", "meaning-v2")).toMatchObject({ kind: "reuse" });
  });

  it("regrades under other judge settings, and when the stored run never recorded them", () => {
    const s = store();
    s.save(report([trial(1)]));
    const planWith = (judge: RecordedJudge) =>
      s.plan({ scenario, trials: 3, strategy: "current", fingerprint: "f1", judge });
    expect(planWith(judgeOf())).toMatchObject({ kind: "reuse" });
    expect(
      planWith(judgeOf("meaning-v1", { settings: { ...settings, thinkingLevel: "high" } })),
    ).toMatchObject({ kind: "regrade" });
    expect(
      planWith(judgeOf("meaning-v1", { settings: { ...settings, endpoint: null } })),
    ).toMatchObject({ kind: "regrade" });

    // A run from before judge settings were recorded may have been graded under others.
    const { settings: _, ...unrecorded } = judgeOf();
    s.save(report([trial(1)], { fingerprint: "f2", judge: unrecorded }));
    expect(
      s.plan({ scenario, trials: 3, strategy: "current", fingerprint: "f2", judge: judgeOf() }),
    ).toMatchObject({ kind: "regrade" });
  });

  it("never reuses legacy reports, infrastructure failures, or trials it cannot regrade", () => {
    const s = store();
    const legacy = s.save(report([trial(1)], { fingerprint: null }), { label: "clean-v7/main" });
    expect(legacy).toMatchObject({ legacy: true, label: "clean-v7/main" });
    expect(() => s.save(report([trial(1)], { fingerprint: null }))).toThrow("already");
    // A fingerprint that is not a hash never becomes a path.
    const edited = report([trial(1)]);
    edited.fingerprint = { run: "../../outside", cases: { "lease/current": "f1" } };
    expect(s.save(edited)).toMatchObject({
      legacy: true,
      fingerprint: expect.stringMatching(/^legacy-/),
    });
    expect(plan(s)).toEqual({ kind: "run" });
    s.save(
      report([
        trial(1, { status: "failed", category: "provider" }),
        trial(2, { cleanupFailed: true }),
        trial(3, { evidence: undefined }),
      ]),
    );
    expect(plan(s)).toEqual({ kind: "run" });
    // A case checked in code alone needs its evidence too: its checks may have changed.
    const plain: EvalCase = { ...scenario, judge: undefined, observe: undefined };
    s.save(report([trial(1, { evidence: undefined })], { fingerprint: "f9" }));
    expect(
      s.plan({ scenario: plain, trials: 3, strategy: "current", fingerprint: "f9", judge: null }),
    ).toEqual({ kind: "run" });
    // A trial that failed before grading needs no evidence: no judge ever saw it.
    s.save(
      report([
        trial(1, { status: "failed", category: "agent", criteria: [], evidence: undefined }),
      ]),
    );
    expect(plan(s)).toMatchObject({ kind: "reuse", trials: [{ trial: 1 }] });
  });

  it("regrades stored trials when a case's checks change but its inputs do not", async () => {
    const s = store();
    s.save(report([trial(1), trial(2)]));
    const planFor = (current: EvalCase) =>
      s.plan({
        scenario: current,
        trials: 3,
        strategy: "current",
        fingerprint: "f1",
        judge: judgeOf(),
      });
    expect(planFor(scenario)).toMatchObject({ kind: "reuse" });
    const stricter: EvalCase = {
      ...scenario,
      grade: (e) => [{ id: "answered", pass: e.text.includes("60 days") }],
    };
    const changed = planFor(stricter);
    expect(changed).toMatchObject({ kind: "regrade", trials: [{ trial: 1 }, { trial: 2 }] });
    const judge = vi.fn<EvalJudge>(async () => ({ pass: true, reason: "fine" }));
    const [first] = (changed as { trials: TrialResult[] }).trials;
    expect(await regradeTrial(stricter, first!, judge, 1000)).toMatchObject({
      status: "failed",
      reason: "Outcome criteria failed",
      criteria: [{ id: "answered", pass: false }],
    });
    // A judge is asked about meaning only once the checks hold.
    expect(judge).not.toHaveBeenCalled();
  });

  it("regrades a stored verdict when the case asks the judge something else", () => {
    const s = store();
    s.save(report([trial(1), trial(2, { judgedOn: undefined })]));
    const planFor = (current: EvalCase) =>
      s.plan({
        scenario: current,
        trials: 1,
        strategy: "current",
        fingerprint: "f1",
        judge: judgeOf(),
      });
    expect(planFor(scenario)).toMatchObject({ kind: "reuse" });
    const reworded: EvalCase = {
      ...scenario,
      judge: (e) => ({ rubric: "States 60 days", evidence: e.text }),
    };
    expect(planFor(reworded)).toMatchObject({ kind: "regrade" });
    // A verdict stored before the judge's question was recorded is graded again too.
    expect(
      s.plan({ scenario, trials: 2, strategy: "current", fingerprint: "f1", judge: judgeOf() }),
    ).toMatchObject({ kind: "regrade" });
  });

  it("keeps stored trial numbers when an earlier trial is not usable", () => {
    const s = store();
    s.save(report([trial(1, { status: "failed", category: "provider" }), trial(2)]));
    expect(plan(s)).toMatchObject({ kind: "reuse", trials: [{ trial: 2 }] });
    // Trials past the number wanted do not make a run a better source.
    s.save(report([trial(4), trial(5), trial(6)]));
    expect(plan(s)).toMatchObject({ kind: "reuse", trials: [{ trial: 2 }] });
  });

  it("prefers the current judge once a run has the trials wanted", () => {
    const s = store();
    s.save(report([trial(1), trial(2), trial(3), trial(4)], { rubric: "meaning-v0" }));
    s.save(report([trial(1), trial(2), trial(3)]));
    expect(plan(s)).toMatchObject({ kind: "reuse", trials: [{}, {}, {}] });
  });

  it("prefers the stored run with more trials", () => {
    const s = store();
    s.save(report([trial(1)], { startedAt: "2026-11-15T00:00:00.000Z" }));
    s.save(report([trial(1), trial(2), trial(3)], { startedAt: "2026-11-14T00:00:00.000Z" }));
    expect(plan(s)).toMatchObject({ kind: "reuse", trials: [{}, {}, {}] });
  });
});

describe("regrading a stored trial", () => {
  it("grades the stored evidence with the current judge, without running the bot", async () => {
    const judge = vi.fn<EvalJudge>(async () => ({ pass: false, reason: "Says 60 days" }));
    const result = await regradeTrial(scenario, trial(1), judge, 1000);
    expect(judge).toHaveBeenCalledWith(
      { rubric: "States 90 days", evidence: "90 days" },
      expect.any(AbortSignal),
    );
    expect(result).toMatchObject({
      status: "failed",
      category: "agent",
      reason: "Outcome criteria failed",
      judgment: { pass: false, reason: "Says 60 days" },
      criteria: [
        { id: "answered", pass: true },
        { id: "semantic-outcome", pass: false },
      ],
      observations: { searched: { present: true } },
      evidence: evidence("90 days"),
    });
  });

  it("grades a deterministic failure again and keeps a trial that never reached grading", async () => {
    const judge = vi.fn<EvalJudge>(async () => ({ pass: true, reason: "fine" }));
    const failed = trial(1, {
      status: "failed",
      category: "agent",
      reason: "Outcome criteria failed",
      criteria: [{ id: "answered", pass: false }],
      judgment: undefined,
      evidence: evidence(""),
    });
    expect(await regradeTrial(scenario, failed, judge, 1000)).toMatchObject({
      status: "failed",
      reason: "Outcome criteria failed",
      criteria: [{ id: "answered", pass: false }],
    });
    const early = trial(2, {
      status: "failed",
      category: "product",
      criteria: [],
      reason: "x",
      evidence: undefined,
    });
    expect(await regradeTrial(scenario, early, judge, 1000)).toEqual(early);
    expect(judge).not.toHaveBeenCalled();
  });

  it("gives judges back the maps a stored trial was graded on", async () => {
    const mapped: EvalCase = {
      ...scenario,
      judge: (e) => ({
        rubric: "Drafted",
        evidence: [...(e.apps!.mail as unknown as { drafts: Map<string, string> }).drafts.values()],
      }),
    };
    const live = {
      ...evidence("done"),
      apps: { mail: { drafts: new Map([["d1", "Hi https://private.test/x"]]) } },
    };
    const judge = vi.fn<EvalJudge>(async () => ({ pass: true, reason: "ok" }));
    await regradeTrial(mapped, trial(1, { evidence: evidenceSnapshot(live, []) }), judge, 1000);
    // Fixture links stay so the regrade sees what the live grade saw; credentials do not.
    expect(judge).toHaveBeenCalledWith(
      { rubric: "Drafted", evidence: ["Hi https://private.test/x"] },
      expect.anything(),
    );
    expect(JSON.stringify(evidenceSnapshot({ key: "sk-live123 and k1" }, ["k1"]))).toBe(
      '{"key":"[redacted] and [redacted]"}',
    );
  });

  it("grades a trial that had no criteria and gives checks back the dates they were graded on", async () => {
    const judge = vi.fn<EvalJudge>(async () => ({ pass: true, reason: "fine" }));
    const dated: EvalCase = {
      ...scenario,
      judge: undefined,
      observe: undefined,
      grade: (e) => [
        { id: "clock", pass: (e as unknown as { now: Date }).now.getTime() === 1_000 },
      ],
    };
    const empty = trial(1, {
      status: "failed",
      category: "agent",
      criteria: [],
      evidence: evidenceSnapshot({ now: new Date(1_000) }, []),
    });
    expect(await regradeTrial(dated, empty, judge, 1000)).toMatchObject({
      status: "passed",
      criteria: [{ id: "clock", pass: true }],
    });
  });

  it("labels a regraded failure the way the run did", async () => {
    const judge = vi.fn<EvalJudge>(async () => ({ pass: false, reason: "no" }));
    const issue = "The offline sandbox refused a shell command.";
    expect(
      await regradeTrial(scenario, trial(1, { harnessIssues: [issue] }), judge, 1000),
    ).toMatchObject({ status: "failed", category: "harness", reason: issue });
  });

  it("leaves the trial incomplete when the judge fails", async () => {
    const judge = vi.fn<EvalJudge>(async () => {
      throw new Error("judge down");
    });
    expect(await regradeTrial(scenario, trial(1), judge, 1000)).toMatchObject({
      status: "failed",
      category: "incomplete",
      reason: "Judge unavailable: judge down",
    });
  });
});
