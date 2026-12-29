import { describe, expect, it } from "vitest";
import { observationToolResult } from "../../computers/screens/computer-tools.js";
import type { LoopGuardStreak } from "./tool-loop.js";
import {
  advanceOverLimitActionCalls,
  advanceToolCallLoopGuard,
  advanceToolLoopWindow,
  crossToolLoopStopText,
  emptyToolLoopWindow,
  extractToolResources,
  isLoopGuardStopText,
  loopGuardStop,
  loopGuardStopText,
  MAX_CONSECUTIVE_OVER_LIMIT_ACTION_CALLS,
  normalizeToolArguments,
  normalizeToolResultText,
  overLimitStopText,
  replayToolLoopWindow,
  steerToolLoopWindow,
  TOOL_LOOP_WINDOW_STOP_AFTER_WARNING,
  TOOL_LOOP_WINDOW_WARN_AT,
  toolArgumentsOverlap,
  toolCallStreakLength,
  toolResultFingerprint,
  toolResultMadeProgress,
  withToolLoopWarning,
} from "./tool-loop.js";
import { TOOL_LOOP_WINDOW_WARNING } from "./tool-loop.prompt.js";

const answer = (text: string) => toolResultFingerprint({ content: [{ type: "text", text }] });
const failure = (text = "missing script") => toolResultFingerprint(undefined, new Error(text));

/** The call that stops one command repeated with `seen(call)` as each call's answer, if any. */
function identicalStopsAt(seen: (call: number) => string | undefined) {
  let streak = { key: undefined as string | undefined, count: 0 };
  let previous: string | undefined;
  for (let call = 1; call <= 60; call += 1) {
    const result = advanceToolCallLoopGuard(streak, "shell", { command: "cat job.log" }, previous);
    streak = result.streak;
    if (result.stuck) return call;
    previous = seen(call);
  }
  return undefined;
}

/** What a tool returned, fingerprinted as the model reads it: its JSON as text. */
const returned = (value: unknown) =>
  toolResultFingerprint({ content: [{ type: "text", text: JSON.stringify(value) }] });

type Call = { name: string; args: unknown; result: string };

/**
 * The response whose call stops `respond(response)`'s calls, read the way the run loop reads
 * them: each call sees the answer of the streak's last call, and a response's calls finish
 * together before the next response.
 */
function stopsAtResponse(respond: (response: number) => Call[], responses = 60) {
  let streak: LoopGuardStreak = { key: undefined, count: 0 };
  const results = new Map<string, string>();
  for (let response = 1; response <= responses; response += 1) {
    const calls = respond(response);
    for (const [index, call] of calls.entries()) {
      const previous = streak.executionId ? results.get(streak.executionId) : undefined;
      const guard = advanceToolCallLoopGuard(streak, call.name, call.args, previous, response);
      if (guard.streak !== streak)
        streak = { ...guard.streak, executionId: `${response}-${index}` };
      if (guard.stuck) return { response, streak };
    }
    for (const [index, call] of calls.entries()) results.set(`${response}-${index}`, call.result);
  }
  return { response: undefined, streak };
}

const REWORDED = ["Continuing.", "On it.", "Proceeding with both tasks.", "Still working."];
const progress = (response: number) => `${REWORDED[response % REWORDED.length]} (${response})`;
const silent = returned({ stdout: "", stderr: "", code: 0 });
/** A name without digits, so consecutive inputs never differ only by numbers. */
const word = (n: number) => String.fromCharCode(97 + (n % 26)).repeat(1 + Math.floor(n / 26));

describe("advanceToolCallLoopGuard", () => {
  it("allows a parallel Open Connector batch with distinct action inputs", () => {
    let streak = { key: undefined as string | undefined, count: 0 };

    for (let index = 0; index < 20; index += 1) {
      const result = advanceToolCallLoopGuard(streak, "mcp__open-connector__execute_action", {
        actionId: "records.get",
        input: { recordId: index + 1 },
      });
      streak = result.streak;
      expect(result.stuck).toBe(false);
    }
  });

  it("stops six consecutive identical calls that return the same tool error", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    let stuck = false;

    for (let index = 0; index < 6; index += 1) {
      const result = advanceToolCallLoopGuard(streak, "shell", { command: "npm test" }, failure());
      streak = result.streak;
      stuck = result.stuck;
    }

    expect(stuck).toBe(true);
    expect(streak.count).toBe(6);
  });

  it.each([
    [
      { command: "npm test", cwd: "/workspace" },
      { cwd: "/workspace", command: "npm test" },
    ],
    [
      { input: { command: "npm test", cwd: "/workspace" } },
      { input: { cwd: "/workspace", command: "npm test" } },
    ],
    [
      { actions: [{ kind: "click", ref: "target" }] },
      { actions: [{ ref: "target", kind: "click" }] },
    ],
  ])("stops repeated failures despite object field order: %j", (first, second) => {
    let streak = { key: undefined as string | undefined, count: 0 };
    let stoppedAt: number | undefined;
    for (let call = 1; call <= 40; call += 1) {
      const result = advanceToolCallLoopGuard(
        streak,
        "fixture_tool",
        call % 2 ? first : second,
        failure(),
      );
      streak = result.streak;
      if (result.stuck) {
        stoppedAt = call;
        break;
      }
    }
    expect(stoppedAt).toBe(6);
    expect(streak.count).toBe(6);
  });

  it("counts similar text arguments despite reordered fields", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    let stoppedAt: number | undefined;
    for (let call = 1; call <= 40; call += 1) {
      const command = `echo noop-${call}`;
      const args = call % 2 ? { command, cwd: "/workspace" } : { cwd: "/workspace", command };
      const result = advanceToolCallLoopGuard(streak, "shell", args, failure());
      streak = result.streak;
      if (result.stuck) {
        stoppedAt = call;
        break;
      }
    }
    expect(stoppedAt).toBe(25);
  });

  it("keeps polling new results when argument fields are reordered", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    for (let call = 1; call <= 60; call += 1) {
      const args =
        call % 2
          ? { command: "cat job.log", cwd: "/workspace" }
          : { cwd: "/workspace", command: "cat job.log" };
      const result = advanceToolCallLoopGuard(streak, "shell", args, answer(`Progress ${call}`));
      streak = result.streak;
      expect(result.stuck).toBe(false);
    }
  });

  it("counts reordered identical calls only once in a model response", () => {
    const first = advanceToolCallLoopGuard(
      { key: undefined, count: 0 },
      "shell",
      { command: "npm test", cwd: "/workspace" },
      failure(),
      1,
    );
    const repeated = advanceToolCallLoopGuard(
      first.streak,
      "shell",
      { cwd: "/workspace", command: "npm test" },
      failure(),
      1,
    );
    expect(repeated.streak).toBe(first.streak);
    expect(repeated.stuck).toBe(false);
  });

  it.each([
    [
      [{ ref: "alpha" }, { ref: "beta" }],
      [{ ref: "beta" }, { ref: "alpha" }],
    ],
    [{ field1: "value" }, { field2: "value" }],
  ])("keeps array order and object field names significant: %j", (first, second) => {
    let streak = { key: undefined as string | undefined, count: 0 };
    for (let call = 1; call <= 40; call += 1) {
      const result = advanceToolCallLoopGuard(
        streak,
        "fixture_tool",
        { input: call % 2 ? first : second },
        // A new failure each time, so only matching inputs could make these one run.
        failure(`attempt ${call}`),
      );
      streak = result.streak;
      expect(result.stuck).toBe(false);
    }
  });

  it("accepts omitted optional arguments represented by undefined", () => {
    const result = advanceToolCallLoopGuard({ key: undefined, count: 0 }, "ask_user", {
      question: "Continue?",
      options: undefined,
    });
    const repeated = advanceToolCallLoopGuard(result.streak, "ask_user", { question: "Continue?" });
    expect(repeated.streak.count).toBe(2);
    expect(repeated.stuck).toBe(false);
  });

  it("stops calls that differ only by a number in a text argument", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    let calls = 0;
    let stuck = false;

    while (!stuck && calls < 50) {
      calls += 1;
      const result = advanceToolCallLoopGuard(streak, "shell", { command: `echo noop-${calls}` });
      streak = result.streak;
      stuck = result.stuck;
    }

    expect(calls).toBe(25);
    expect(toolCallStreakLength(streak)).toBe(25);
  });

  it("reports the run that stopped it, identical or near-identical, in the stop text", () => {
    const stopText = (command: (call: number) => string) => {
      let streak = { key: undefined as string | undefined, count: 0 };
      for (let call = 1; call < 50; call += 1) {
        const result = advanceToolCallLoopGuard(
          streak,
          "shell",
          { command: command(call) },
          failure(),
        );
        streak = result.streak;
        if (result.stuck) return loopGuardStopText("shell", streak);
      }
      throw new Error("never stopped");
    };

    expect(stopText(() => "npm test")).toContain(" with the same input 6 times in a row");
    expect(stopText((call) => `echo noop-${call}`)).toContain(
      " with nearly the same input 25 times",
    );
    expect(isLoopGuardStopText(stopText(() => "npm test"))).toBe(true);
    expect(isLoopGuardStopText("An ordinary reply")).toBe(false);
    expect(isLoopGuardStopText(stopText((call) => `echo noop-${call}`))).toBe(true);
  });

  it("keeps the identical stop count when a longer similar streak precedes it", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    for (let call = 1; call <= 10; call += 1) {
      streak = advanceToolCallLoopGuard(streak, "shell", { command: `echo noop-${call}` }).streak;
    }
    for (let call = 0; call < 6; call += 1) {
      streak = advanceToolCallLoopGuard(
        streak,
        "shell",
        { command: "echo noop-11" },
        failure(),
      ).streak;
    }
    expect(loopGuardStopText("shell", streak)).toContain(" with the same input 6 times in a row");
  });

  it.each([
    ["shell", (n: number) => ({ command: `sed -n '${n * 100},${n * 100 + 99}p' big.log` })],
    ["browser_act", (n: number) => ({ actions: [{ kind: "click", ref: `e${n + 2}` }] })],
    ["browser_navigate", (n: number) => ({ url: `https://fixture.test/list?page=${n}` })],
  ])("lets a 12-step %s sequence that differs only by numbers finish", (name, input) => {
    let streak = { key: undefined as string | undefined, count: 0 };
    for (let step = 1; step <= 12; step += 1) {
      const result = advanceToolCallLoopGuard(streak, name, input(step));
      streak = result.streak;
      expect(result.stuck).toBe(false);
    }
  });

  it("lets a similar run broken by another call start over", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    for (let index = 0; index < 20; index += 1) {
      const command = index % 5 === 4 ? "pwd" : `echo noop-${index}`;
      const result = advanceToolCallLoopGuard(streak, "shell", { command });
      streak = result.streak;
      expect(result.stuck).toBe(false);
    }
  });

  it.each([
    ["the same failure", () => failure(), 6],
    ["the same answer", () => answer("Still loading"), 25],
    ["an unknown answer", () => undefined, 25],
    ["a new answer each time", (call: number) => answer(`Downloaded ${call * 10}%`), undefined],
    // Only the first switch is new; after that both are known.
    ["alternating failures", (call: number) => failure(call % 2 ? "a" : "b"), 7],
    ["alternating answers", (call: number) => answer(call % 2 ? "a" : "b"), 26],
    // The first failure, from call 5, starts the run the sixth failing call stops.
    ["a failure after four answers", (call: number) => (call <= 4 ? answer("ok") : failure()), 10],
    // Call 20's new answer starts the run over from it, so its 25th repeat stops.
    ["an answer that changes at call 20", (call: number) => answer(call < 20 ? "a" : "b"), 44],
    // A wait with transient errors: the first error starts the run over from call 4.
    ["one error in a wait", (call: number) => (call === 4 ? failure() : answer("pending")), 28],
    [
      "an error every third answer in a wait",
      (call: number) => (call % 3 === 1 && call > 1 ? failure() : answer("pending")),
      28,
    ],
    // A failing exit code can be a wait too (`sleep 30; test -f done`).
    [
      "a failing shell exit code",
      () => toolResultFingerprint({ stdout: "", stderr: "1 test failed", code: 1 }),
      25,
    ],
  ])("stops an identical repeat that got %s at the expected call", (_, seen, stopsAt) => {
    expect(identicalStopsAt(seen)).toBe(stopsAt);
  });

  it.each([
    ["identical", () => "npm test", 6],
    ["digits-only", (call: number) => `cat page-${call}.txt`, 25],
  ])("counts %s calls once per model response", (_, command, limit) => {
    const stopsAt = (response: (call: number) => number) => {
      let streak = { key: undefined as string | undefined, count: 0 };
      for (let call = 1; call <= limit; call += 1) {
        const result = advanceToolCallLoopGuard(
          streak,
          "shell",
          { command: command(call) },
          failure(),
          response(call),
        );
        streak = result.streak;
        if (result.stuck) return call;
      }
      return undefined;
    };

    expect(stopsAt(() => 1)).toBeUndefined();
    expect(stopsAt((call) => call)).toBe(limit);
  });

  it.each([
    [
      "an update that was not posted",
      returned({ ok: true, note: "This update was not posted. Keep working." }),
    ],
    ["a plain acknowledgement", returned({ ok: true })],
    ["the same failure", failure("Messaging is unavailable here.")],
  ])("stops a reworded message that keeps getting %s at the 25th response", (_, result) => {
    for (const perResponse of [1, 2]) {
      const { response, streak } = stopsAtResponse((n) =>
        Array.from({ length: perResponse }, (_, index) => ({
          name: "message_user",
          args: { message: `${progress(n)} ${"part ".repeat(index)}` },
          result,
        })),
      );
      expect(response).toBe(25);
      expect(loopGuardStop(streak)).toEqual({ kind: "same_result", count: 25 });
      const text = loopGuardStopText("Message user", streak);
      expect(text).toContain("Message user with the same result 25 times in a row");
      expect(isLoopGuardStopText(text)).toBe(true);
    }
  });

  it("stops a tool with varied input that keeps getting the same screen", () => {
    const frame = toolResultFingerprint({ details: { frameId: "frame-a" } });
    const { response } = stopsAtResponse((n) => [
      {
        name: "computer_act",
        args: { actions: [{ kind: "key", text: `ctrl+${"lrt"[n % 3]}` }] },
        result: frame,
      },
    ]);
    expect(response).toBe(25);
  });

  it("does not count a response that also called another tool", () => {
    const ack = returned({ ok: true });
    const { response } = stopsAtResponse((n) => [
      ...(n === 1 ? [{ name: "read_file", args: { path: "a" }, result: returned("a") }] : []),
      { name: "message_user", args: { message: progress(n) }, result: ack },
    ]);
    expect(response).toBe(26);
  });

  it("starts the same-result run over when the answer changes", () => {
    const { response } = stopsAtResponse((n) => [
      { name: "message_user", args: { message: progress(n) }, result: returned({ ok: n > 10 }) },
    ]);
    // Response 11 is the first with a new answer, so it starts the run its 25th response stops.
    expect(response).toBe(35);
  });

  it.each([
    // Success names the file, so each answer is new.
    [
      "write_file across many files",
      (n: number) => [
        {
          name: "write_file",
          args: { path: `src/file-${"abcdefgh"[n % 8]}${n}.ts`, content: "x" },
          result: returned({ ok: true, path: `src/file-${"abcdefgh"[n % 8]}${n}.ts` }),
        },
      ],
    ],
    [
      "several write_file calls per response",
      (n: number) =>
        ["a", "b", "c"].map((name) => ({
          name: "write_file",
          args: { path: `${name}/${n}.md`, content: "x" },
          result: returned({ ok: true, path: `${name}/${n}.md` }),
        })),
    ],
    // Silent commands answer the same whatever they ran, but real work mixes in other tools.
    [
      "silent shell commands between file writes",
      (n: number) =>
        n % 3 === 0
          ? [
              {
                name: "write_file",
                args: { path: `out/${n}.txt` },
                result: returned({ ok: true, path: `out/${n}.txt` }),
              },
            ]
          : [
              {
                name: "shell",
                args: { command: n % 2 ? `mkdir -p out/${"xyz"[n % 3]}` : "touch out/.keep" },
                result: silent,
              },
            ],
    ],
    [
      "silent shell commands in a response with another tool",
      (n: number) => [
        { name: "shell", args: { command: `cp ${word(n)} b` }, result: silent },
        { name: "read_file", args: { path: "b" }, result: returned({ content: `line ${n}` }) },
      ],
    ],
    // A form fill changes the page tree each step.
    [
      "browser_act through a form",
      (n: number) => [
        {
          name: "browser_act",
          args: { actions: [{ kind: "fill", ref: `e${n}`, text: REWORDED[n % 4] }] },
          result: returned({ ok: true, completed: 1, tree: `form with ${n} fields filled` }),
        },
      ],
    ],
    // Each action that changes the screen gives a new frame.
    [
      "computer_act changing the screen",
      (n: number) => [
        {
          name: "computer_act",
          args: { actions: [{ kind: "type", text: REWORDED[n % 4] }] },
          result: toolResultFingerprint({ details: { frameId: `frame-${n}` } }),
        },
      ],
    ],
  ])("lets %s run on", (_, respond) => {
    expect(stopsAtResponse(respond).response).toBeUndefined();
  });

  it("lets 24 responses in a row get the same answer from varied input", () => {
    const { response } = stopsAtResponse(
      (n) => [
        n % 25 === 0
          ? {
              name: "list_files",
              args: { path: "out" },
              result: returned({ path: "out", entries: [] }),
            }
          : { name: "shell", args: { command: `mkdir -p out/${word(n)}` }, result: silent },
      ],
      100,
    );
    expect(response).toBeUndefined();
  });

  it("keeps the input-based stop text when the same answer also reaches the limit", () => {
    const stop = (command: (call: number) => string) => {
      const { response, streak } = stopsAtResponse((n) => [
        { name: "shell", args: { command: command(n) }, result: answer("Still loading") },
      ]);
      expect(response).toBe(25);
      return loopGuardStopText("Shell", streak);
    };
    expect(stop(() => "cat job.log")).toContain(" with the same input 25 times");
    expect(stop((n) => `cat job-${n}.log`)).toContain(" with nearly the same input 25 times");
  });

  it("fingerprints what the model saw, not timing details", () => {
    expect(toolResultFingerprint({ content: [{ type: "text", text: "ok" }], details: 1 })).toBe(
      toolResultFingerprint({ content: [{ type: "text", text: "ok" }], details: 2 }),
    );
    expect(failure("boom")).not.toBe(failure("bang"));
    expect(toolResultFingerprint({ error: "boom" })).toMatch(/^failed:/);
    expect(answer("boom")).not.toMatch(/^failed:/);
  });

  it("fingerprints screen results by frame, not capture time", () => {
    const screen = (frameId: string, capturedAt: string, unchangedVisualCount: number) =>
      observationToolResult(
        {
          frameId,
          capturedAt,
          image: new Uint8Array([1]),
          mimeType: "image/png",
          width: 1280,
          height: 800,
        },
        "computer acted",
        frameId,
        { unchangedVisualCount },
      );
    const first = screen("frame-a", "2026-01-01T00:00:00.000Z", 1);
    expect(toolResultFingerprint(first)).toBe(
      toolResultFingerprint(screen("frame-a", "2026-01-01T00:00:05.000Z", 2)),
    );
    expect(toolResultFingerprint(first)).not.toBe(
      toolResultFingerprint(screen("frame-b", "2026-01-01T00:00:05.000Z", 2)),
    );
  });
});

describe("advanceOverLimitActionCalls", () => {
  const over = { actions: Array.from({ length: 25 }, () => ({ kind: "click", x: 1, y: 1 })) };
  const ok = { actions: over.actions.slice(0, 24) };

  it("counts over-limit batches in a row across both action tools, even when they differ", () => {
    let count = 0;
    count = advanceOverLimitActionCalls(count, "computer_act", over);
    count = advanceOverLimitActionCalls(count, "browser_act", {
      actions: [...over.actions, ...over.actions],
    });
    count = advanceOverLimitActionCalls(count, "computer_act", over);
    expect(count).toBe(3);
    expect(count).toBeLessThan(MAX_CONSECUTIVE_OVER_LIMIT_ACTION_CALLS);
    expect(advanceOverLimitActionCalls(count, "computer_act", over)).toBe(
      MAX_CONSECUTIVE_OVER_LIMIT_ACTION_CALLS,
    );
  });

  it("counts expanded computer actions while leaving browser batches unexpanded", () => {
    const actions = Array.from({ length: 13 }, () => ({
      kind: "click",
      x: 1,
      y: 1,
      double: true,
    }));
    expect(advanceOverLimitActionCalls(3, "computer_act", { actions })).toBe(
      MAX_CONSECUTIVE_OVER_LIMIT_ACTION_CALLS,
    );
    expect(advanceOverLimitActionCalls(3, "computer_act", { actions: actions.slice(0, 12) })).toBe(
      0,
    );
    expect(advanceOverLimitActionCalls(3, "browser_act", { actions })).toBe(0);
  });

  it("ignores other tools and resets on a batch within the limit", () => {
    expect(advanceOverLimitActionCalls(2, "computer_observe", {})).toBe(2);
    expect(advanceOverLimitActionCalls(2, "computer_act", ok)).toBe(0);
    expect(advanceOverLimitActionCalls(2, "browser_act", undefined)).toBe(0);
  });
});

const stalePing = (seq: number) => ({
  stdout: `PING 10.0.10.108: 56 data bytes\n64 bytes from 10.0.10.108: icmp_seq=${seq} ttl=64 time=1.${seq} ms\n`,
  stderr: "",
  code: 0,
});
const refusedPing = {
  stdout: "ping: connect: Network is unreachable\n",
  stderr: "",
  code: 0,
};

function spinTrace(
  count: number,
  call: (n: number) => { name: string; args: unknown; result?: unknown; error?: unknown },
) {
  return Array.from({ length: count }, (_, index) => call(index + 1));
}

describe("rolling cross-tool window", () => {
  it("treats reworded commands on the same host as overlapping", () => {
    expect(normalizeToolArguments({ command: "Ping", cwd: "/tmp" })).toBe(
      normalizeToolArguments({ cwd: "/tmp", command: "Ping" }),
    );
    expect(extractToolResources({ command: "ping -c 1 10.0.10.108" })).toContain("10.0.10.108");
    expect(
      toolArgumentsOverlap("shell", { command: "ping -c 1 10.0.10.108" }, "shell", {
        command: "timeout 5 ping 10.0.10.108",
      }),
    ).toBe(true);
    expect(
      toolArgumentsOverlap("shell", { command: "ping -c 1 10.0.10.108" }, "browser_navigate", {
        url: "http://10.0.10.108/status",
      }),
    ).toBe(true);
    expect(
      toolArgumentsOverlap("shell", { command: "ping -c 1 10.0.10.1" }, "shell", {
        command: "ping -c 1 10.0.10.2",
      }),
    ).toBe(false);
    expect(
      toolArgumentsOverlap(
        "write_file",
        { path: "notes/On it. 1.md", content: "x" },
        "write_file",
        { path: "notes/On it. 5.md", content: "x" },
      ),
    ).toBe(false);
  });

  it("ignores ping timings and still treats a refused exit-0 command as no progress", () => {
    expect(normalizeToolResultText(stalePing(1))).toBe(normalizeToolResultText(stalePing(9)));
    expect(
      toolResultMadeProgress(stalePing(2), undefined, [normalizeToolResultText(stalePing(1))]),
    ).toBe(false);
    expect(toolResultMadeProgress(refusedPing, undefined, [])).toBe(false);
    expect(
      toolResultMadeProgress(
        { stdout: "", stderr: "connect: Connection refused", code: 0 },
        undefined,
        [],
      ),
    ).toBe(false);
    expect(
      toolResultMadeProgress({ entries: [{ path: "report.csv", size: 2048 }] }, undefined, [
        normalizeToolResultText({ entries: [{ path: "report.csv", size: 1024 }] }),
      ]),
    ).toBe(true);
    const listing = (size: number) => ({
      path: "downloads",
      entries: [{ path: "downloads/report.csv", kind: "file", size }],
    });
    expect(
      toolResultMadeProgress(listing(2048), undefined, [normalizeToolResultText(listing(1024))]),
    ).toBe(true);
  });

  it("warns once, then stops, when tools oscillate on the same stale target", () => {
    const tools = ["shell", "browser_navigate", "mcp__crm__get_account"] as const;
    const trace = spinTrace(40, (n) => ({
      name: tools[n % tools.length]!,
      args:
        n % 3 === 1
          ? { command: `ping -c ${n} 10.0.10.108` }
          : n % 3 === 2
            ? { url: `http://10.0.10.108/status?try=${n}` }
            : { account: "10.0.10.108", view: `invoice-${n}` },
      result: n % 3 === 0 ? { error: "account lookup timed out" } : stalePing(n),
    }));
    const replay = replayToolLoopWindow(trace);
    expect(replay.warnedAt).toBe(TOOL_LOOP_WINDOW_WARN_AT + 1);
    expect(replay.stoppedAt).toBe(
      TOOL_LOOP_WINDOW_WARN_AT + 1 + TOOL_LOOP_WINDOW_STOP_AFTER_WARNING,
    );
    expect(replay.window.score).toBeGreaterThanOrEqual(TOOL_LOOP_WINDOW_WARN_AT);
    expect(replay.window.warned).toBe(true);
    expect(replay.window.stop).toBe(true);
  });

  it("counts reworded shell commands on one host with no new output", () => {
    const commands = [
      "ping -c 1 10.0.10.108",
      "timeout 4 ping 10.0.10.108",
      "ping -W 2 -c 2 10.0.10.108",
    ];
    const replay = replayToolLoopWindow(
      spinTrace(40, (n) => ({
        name: "shell",
        args: { command: commands[n % 3]! },
        result: stalePing(n),
      })),
    );
    expect(replay.warnedAt).toBe(TOOL_LOOP_WINDOW_WARN_AT + 1);
    expect(replay.stoppedAt).toBe(
      TOOL_LOOP_WINDOW_WARN_AT + 1 + TOOL_LOOP_WINDOW_STOP_AFTER_WARNING,
    );
  });

  it("does not treat assistant narration as a window reset", () => {
    let window = emptyToolLoopWindow();
    let warned = 0;
    for (let call = 1; call <= 21; call += 1) {
      const next = advanceToolLoopWindow(
        window,
        "shell",
        { command: `ping -c ${call} 10.0.10.108` },
        stalePing(call),
      );
      window = next.window;
      if (next.warn) warned += 1;
    }
    expect(warned).toBe(1);
    expect(window.warned).toBe(true);
    expect(window.calls).toHaveLength(21);
  });

  it("fires the warning once and stops only after more repetitive calls", () => {
    let window = emptyToolLoopWindow();
    const warnings: number[] = [];
    let stoppedAt: number | undefined;
    for (let call = 1; call <= 40; call += 1) {
      const next = advanceToolLoopWindow(
        window,
        call % 2 ? "shell" : "browser_snapshot",
        call % 2
          ? { command: "curl -sS http://10.0.10.108/health" }
          : { url: "http://10.0.10.108/health" },
        { stdout: "connection refused", stderr: "", code: 0 },
      );
      window = next.window;
      if (next.warn) warnings.push(call);
      if (next.stop && stoppedAt === undefined) stoppedAt = call;
    }
    expect(warnings).toHaveLength(1);
    expect(stoppedAt).toBe(warnings[0]! + TOOL_LOOP_WINDOW_STOP_AFTER_WARNING);
    expect(window.score).toBeGreaterThanOrEqual(TOOL_LOOP_WINDOW_WARN_AT);
    const warned = withToolLoopWarning({ stdout: "connection refused", code: 0 }) as {
      notice: string;
    };
    expect(warned.notice).toBe(TOOL_LOOP_WINDOW_WARNING);
    expect(toolResultFingerprint(warned)).toBe(
      toolResultFingerprint({ stdout: "connection refused", code: 0 }),
    );
    const listing = {
      path: "downloads",
      entries: [{ path: "downloads/report.csv", kind: "file", size: 1024 }],
    };
    expect(
      toolResultFingerprint({
        content: [{ type: "text", text: JSON.stringify(withToolLoopWarning(listing)) }],
      }),
    ).toBe(toolResultFingerprint({ content: [{ type: "text", text: JSON.stringify(listing) }] }));
    expect(isLoopGuardStopText(crossToolLoopStopText("Shell", 35))).toBe(true);
  });

  it("starts a fresh window after a new user message", () => {
    const first = replayToolLoopWindow(
      spinTrace(TOOL_LOOP_WINDOW_WARN_AT + 1, (n) => ({
        name: "shell",
        args: { command: "ping 10.0.10.108" },
        result: stalePing(n),
      })),
    );
    expect(first.warnedAt).toBe(TOOL_LOOP_WINDOW_WARN_AT + 1);
    const afterUser = replayToolLoopWindow(
      spinTrace(TOOL_LOOP_WINDOW_WARN_AT + 1, (n) => ({
        name: "shell",
        args: { command: "ping 10.0.10.108" },
        result: stalePing(n),
      })),
    );
    expect(afterUser.warnedAt).toBe(TOOL_LOOP_WINDOW_WARN_AT + 1);
    expect(afterUser.stoppedAt).toBeUndefined();
    expect(emptyToolLoopWindow().calls).toEqual([]);
  });

  it("lets a long run across distinct hosts finish without warning or stop", () => {
    const replay = replayToolLoopWindow(
      spinTrace(114, (n) => ({
        name: n % 2 ? "shell" : "browser_navigate",
        args: n % 2 ? { command: `ping -c 1 10.0.20.${n}` } : { url: `http://10.0.30.${n}/alarms` },
        result: {
          stdout: `64 bytes from 10.0.20.${n}: icmp_seq=1 ttl=64 time=2.0 ms\ncell ${n} alarm cleared`,
          code: 0,
        },
      })),
    );
    expect(replay.warnedAt).toBeUndefined();
    expect(replay.stoppedAt).toBeUndefined();
  });

  it("still treats a new PID, temp log path or timestamp as no progress", () => {
    const first = {
      stdout: "worker pid=1201 wrote /tmp/run-1201.log at 2026-12-28T10:00:00Z\nstatus unchanged",
      code: 0,
    };
    const second = {
      stdout: "worker pid=8844 wrote /tmp/run-8844.log at 2026-12-28T10:05:11Z\nstatus unchanged",
      code: 0,
    };
    expect(normalizeToolResultText(first)).toBe(normalizeToolResultText(second));
    expect(toolResultMadeProgress(second, undefined, [normalizeToolResultText(first)])).toBe(false);
    const replay = replayToolLoopWindow(
      spinTrace(40, (n) => ({
        name: "shell",
        args: { command: "tail -n 20 /tmp/run-bg.log; echo pid=$$" },
        result: {
          stdout: `worker pid=${1000 + n} wrote /tmp/run-${1000 + n}.log at 2026-12-28T10:${String(n).padStart(2, "0")}:00Z\nstatus unchanged`,
          code: 0,
        },
      })),
    );
    expect(replay.warnedAt).toBe(TOOL_LOOP_WINDOW_WARN_AT + 1);
    expect(replay.stoppedAt).toBe(
      TOOL_LOOP_WINDOW_WARN_AT + 1 + TOOL_LOOP_WINDOW_STOP_AFTER_WARNING,
    );
  });

  it("warns and stops when the same targets are revisited after many interleaved calls", () => {
    const targets = [
      {
        name: "shell",
        args: { command: "ping -c 1 10.0.10.108" },
        result: stalePing(1),
      },
      {
        name: "mcp__crm__get_account",
        args: { account: "cust-4411" },
        result: { stdout: "account cust-4411 status=active package=fiber", code: 0 },
      },
      {
        name: "mcp__crm__list_invoices",
        args: { account: "cust-4411", view: "invoices" },
        result: { stdout: "invoice 19 paid 40.00", code: 0 },
      },
      {
        name: "tool_help",
        args: { name: "shell" },
        result: { stdout: "shell runs a command on the computer", code: 0 },
      },
    ];
    const replay = replayToolLoopWindow(
      spinTrace(80, (n) => {
        const target = targets[n % targets.length]!;
        return {
          ...target,
          result: target.name === "shell" ? stalePing(n) : target.result,
        };
      }),
    );
    expect(replay.warnedAt).toBeDefined();
    expect(replay.stoppedAt).toBeDefined();
    expect(replay.window.stop).toBe(true);
  });

  it("does not flag varied xdotool clicks that return a generic ack", () => {
    const replay = replayToolLoopWindow(
      spinTrace(80, (n) => ({
        name: "shell",
        args: { command: `xdotool mousemove ${100 + n * 7} ${200 + n * 3} click 1` },
        result: { stdout: n % 2 ? "ok" : "done", stderr: "", code: 0 },
      })),
    );
    expect(replay.warnedAt).toBeUndefined();
    expect(replay.stoppedAt).toBeUndefined();
    expect(
      toolArgumentsOverlap("shell", { command: "xdotool mousemove 120 340 click 1" }, "shell", {
        command: "xdotool mousemove 480 210 click 1",
      }),
    ).toBe(false);
  });

  it("clears the post-warning stop counter after genuine progress", () => {
    let window = emptyToolLoopWindow();
    for (let call = 1; call <= TOOL_LOOP_WINDOW_WARN_AT + 1; call += 1) {
      window = advanceToolLoopWindow(
        window,
        "shell",
        { command: "ping 10.0.10.108" },
        stalePing(call),
      ).window;
    }
    expect(window.warned).toBe(true);
    for (let call = 1; call <= 4; call += 1) {
      window = advanceToolLoopWindow(
        window,
        "shell",
        { command: "ping 10.0.10.108" },
        stalePing(20 + call),
      ).window;
    }
    expect(window.afterWarning).toBe(4);
    for (let call = 1; call <= 4; call += 1) {
      window = advanceToolLoopWindow(
        window,
        "read_file",
        { path: `site-${call}.txt` },
        { content: [{ type: "text", text: `fresh alarm details for site ${call}` }] },
      ).window;
    }
    expect(window.afterWarning).toBe(0);
    for (let call = 1; call <= TOOL_LOOP_WINDOW_STOP_AFTER_WARNING - 1; call += 1) {
      const next = advanceToolLoopWindow(
        window,
        "shell",
        { command: "ping 10.0.10.108" },
        stalePing(40 + call),
      );
      window = next.window;
      expect(next.stop).toBe(false);
    }
  });

  it("does not treat a changed JSON pid or escaped metadata as progress", () => {
    const first = {
      stdout: JSON.stringify({ pid: 2023561, status: "unchanged", detail: "same dossier" }),
      code: 0,
    };
    const second = {
      stdout: JSON.stringify({ pid: 2023999, status: "unchanged", detail: "same dossier" }),
      code: 0,
    };
    const escaped = {
      stdout:
        '{"payload":"{\\"pid\\":3033001,\\"status\\":\\"unchanged\\",\\"detail\\":\\"same dossier\\"}"}',
      code: 0,
    };
    expect(normalizeToolResultText(first)).toBe(normalizeToolResultText(second));
    expect(toolResultMadeProgress(second, undefined, [normalizeToolResultText(first)])).toBe(false);
    expect(normalizeToolResultText(escaped)).not.toContain("3033001");
  });

  it("compares screenshots by frameId before hex-hash stripping", () => {
    const screen = (frameId: string) => ({ details: { frameId } });
    expect(normalizeToolResultText(screen("frame-aabbccdd1122"))).toBe("frame:frame-aabbccdd1122");
    expect(
      toolResultMadeProgress(screen("frame-aabbccdd1122"), undefined, [
        normalizeToolResultText(screen("frame-aabbccdd1122")),
      ]),
    ).toBe(false);
    expect(
      toolResultMadeProgress(screen("frame-ffffeeee3344"), undefined, [
        normalizeToolResultText(screen("frame-aabbccdd1122")),
      ]),
    ).toBe(true);
  });

  it("treats a re-read dossier from another tool as run-wide duplication", () => {
    const dossier = {
      stdout:
        "customer acct-4411 package fiber status active invoice 19 paid site alpha alarm cleared router core uplink stable notes unchanged across the last check",
      code: 0,
    };
    const replay = replayToolLoopWindow(
      spinTrace(30, (n) => ({
        name: n % 2 ? "shell" : "read_file",
        args: n % 2 ? { command: `cat /tmp/dossier-${n}.txt` } : { path: `notes/dossier-${n}.md` },
        result: dossier,
      })),
    );
    expect(replay.warnedAt).toBeDefined();
    expect(replay.stoppedAt).toBeDefined();
  });

  it("keeps seen tokens and score across mid-run steering", () => {
    let window = emptyToolLoopWindow();
    for (let call = 1; call <= TOOL_LOOP_WINDOW_WARN_AT + 3; call += 1) {
      window = advanceToolLoopWindow(
        window,
        "shell",
        { command: "ping 10.0.10.108" },
        stalePing(call),
      ).window;
    }
    expect(window.warned).toBe(true);
    expect(window.afterWarning).toBeGreaterThan(0);
    const steered = steerToolLoopWindow(window);
    expect(steered.score).toBe(window.score);
    expect(steered.seenTokens).toEqual(window.seenTokens);
    expect(steered.warned).toBe(false);
    expect(steered.afterWarning).toBe(0);
    const next = advanceToolLoopWindow(
      steered,
      "shell",
      { command: "ping 10.0.10.108" },
      stalePing(99),
    );
    expect(next.repetitive).toBe(true);
    expect(next.window.score).toBe(steered.score + 1);
  });

  it("lets a long run finish when each step returns genuinely new output", () => {
    const replay = replayToolLoopWindow(
      spinTrace(100, (n) => ({
        name: "read_file",
        args: { path: "discovery.log", offset: n * 100 },
        result: { content: [{ type: "text", text: `host-${n} 10.1.0.${n} up ports ${n}` }] },
      })),
    );
    expect(replay.warnedAt).toBeUndefined();
    expect(replay.stoppedAt).toBeUndefined();
  });
});

describe("overLimitStopText", () => {
  it("names the over-limit batches and is recognised as a loop-guard stop", () => {
    const text = overLimitStopText("Computer act", 4);
    expect(text).toContain("with too many actions 4 times in a row");
    expect(text).not.toContain("same input");
    expect(isLoopGuardStopText(text)).toBe(true);
  });
});
