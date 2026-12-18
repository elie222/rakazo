import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { digest, openJournal, reconcile } from "./coordinator.mjs";
import { observe } from "./observe.mjs";
import { discoverReplies } from "./rakazo.mjs";

const report = {
  root: "parent",
  sender: "human",
  text: "@bot Test fare",
  receipt: "sent-1",
  body: "[benny:bug]",
};
const thread = (currentReport = report) => ({
  complete: true,
  root: currentReport.root,
  author: currentReport.sender,
  text: currentReport.text,
  changed: false,
  replies: [
    {
      trusted: true,
      changed: false,
      root: currentReport.root,
      receipt: currentReport.receipt,
      text: currentReport.body,
    },
  ],
});
function setup(t, path = ":memory:") {
  const journal = openJournal(path);
  t.after(() => journal.close());
  const calls = [];
  const fixture = {
    verdict: report.body,
    async reproduce(...args) {
      calls.push(args);
      return { verified: true, sha256: digest("proof") };
    },
  };
  return {
    journal,
    report,
    scope: ["chat", "team", "channel"],
    readThread: async () => thread(),
    fixtures: new Map([[digest(report.text), fixture]]),
    calls,
    fixture,
  };
}

test("competing observers share one claim and restarts do not dispatch it again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "benny-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.db");
  const a = setup(t, path),
    b = setup(t, path);
  const results = await Promise.all([reconcile(a), reconcile(b)]);
  assert.deepEqual(results.sort(), ["busy", "verified"]);
  assert.deepEqual([...a.calls, ...b.calls], [[]]);
  const restarted = setup(t, path);
  assert.equal(await reconcile(restarted), "duplicate");
  assert.equal(
    await reconcile({ ...restarted, report: { ...report, receipt: "another" } }),
    "conflict",
  );
  assert.equal(restarted.calls.length, 0);
});

test("an expired worker cannot overwrite its successor", (t) => {
  const { journal } = setup(t);
  const stale = journal.claim("id", "binding", 0);
  assert.equal(journal.claim("id", "binding", 100), undefined);
  assert.equal(journal.claim("id", "changed", 300001), undefined);
  const current = journal.claim("id", "binding", 300001);
  assert.equal(stale("verified", digest("old"), 300002), false);
  assert.equal(current("hold", null, 300003), true);
  assert.equal(journal.get("id").state, "hold");
});

test("untrusted, incomplete, changed or unmapped reports stay on hold", async (t) => {
  for (const alter of [
    (s) => {
      s.complete = false;
    },
    (s) => {
      s.changed = true;
    },
    (s) => {
      s.author = "other";
    },
    (s) => {
      s.text += "?";
    },
    (s) => {
      s.replies.push(s.replies[0]);
    },
    (s) => {
      s.replies[0].trusted = false;
    },
    (s) => {
      s.replies[0].changed = true;
    },
    (s) => {
      s.replies[0].receipt = "wrong";
    },
    (s) => {
      s.replies[0].root = "neighbor";
    },
    (s) => {
      s.replies[0].text = "[benny:other]";
    },
    (_, o) => o.fixtures.clear(),
    (_, o) => {
      o.fixture.verdict = "[benny:performance]";
    },
  ]) {
    const o = setup(t),
      snapshot = thread();
    alter(snapshot, o);
    assert.equal(await reconcile({ ...o, readThread: async () => snapshot }), "hold");
    assert.equal(o.calls.length, 0);
  }
});

test("support verdict stops even if a worker is mapped", async (t) => {
  const o = setup(t),
    snapshot = thread();
  snapshot.replies[0].text = "[benny:other]";
  assert.equal(
    await reconcile({
      ...o,
      report: { ...report, body: "[benny:other]" },
      readThread: async () => snapshot,
    }),
    "stop",
  );
  assert.equal(o.calls.length, 0);
});

test("a local rule runs its fixed fixture once per newly worded report", async (t) => {
  const options = setup(t);
  const matchedTexts = [];
  const fixtures = [
    { ...options.fixture, verdict: "[benny:performance]", matches: () => false },
    {
      ...options.fixture,
      matches(text) {
        matchedTexts.push(text);
        return text.startsWith("@bot ") && text.endsWith("fare is doubled");
      },
    },
  ];

  for (const location of ["dock", "terminal"]) {
    const unseen = {
      ...report,
      root: location,
      receipt: `sent-${location}`,
      text: `@bot At the ${location}, the fare is doubled`,
    };
    const delivery = {
      ...options,
      fixtures,
      report: unseen,
      readThread: async () => thread(unseen),
    };
    const results = await Promise.all([reconcile(delivery), reconcile(delivery)]);
    assert.deepEqual(results.sort(), ["busy", "verified"]);
    assert.equal(await reconcile(delivery), "duplicate");
    assert.equal(
      await reconcile({ ...delivery, report: { ...unseen, text: `${unseen.text}!` } }),
      "conflict",
    );
  }
  assert.deepEqual(matchedTexts, [
    "@bot At the dock, the fare is doubled",
    "@bot At the terminal, the fare is doubled",
  ]);
  assert.deepEqual(options.calls, [[], []]);
});

test("rules are never evaluated for untrusted or stopped threads", async (t) => {
  const checkedTexts = [];
  for (const body of ["[benny:bug]", "[benny:other]"]) {
    const options = setup(t);
    const delivered = { ...report, body };
    const snapshot = thread(delivered);
    snapshot.replies[0].trusted = body === "[benny:other]";
    const state = await reconcile({
      ...options,
      report: delivered,
      readThread: async () => snapshot,
      fixtures: [{ ...options.fixture, matches: (text) => checkedTexts.push(text) > 0 }],
    });
    assert.equal(state, body === "[benny:other]" ? "stop" : "hold");
    assert.deepEqual(options.calls, []);
  }
  assert.deepEqual(checkedTexts, []);
});

test("a missing, ambiguous, or invalid rule holds without running a fixture", async (t) => {
  const matching = { matches: () => true, verdict: report.body };
  const performance = { ...matching, verdict: "[benny:performance]" };
  const fail = () => {
    throw Error("fixture rule");
  };
  for (const [description, rules] of [
    ["no match", [{ ...matching, matches: () => false }]],
    ["two matches for one verdict", [matching, matching]],
    ["two matches across verdicts", [matching, performance]],
    ["one match for a different verdict", [performance]],
    ["malformed rule", [matching, { verdict: report.body }]],
    ["nonboolean result", [matching, { ...matching, matches: () => 0 }]],
    ["async result", [{ ...matching, matches: async () => true }]],
    ["throwing rule", [matching, { ...matching, matches: fail }]],
    ["rejected async result", [{ ...matching, matches: async () => fail() }]],
  ]) {
    await t.test(description, async (t) => {
      const options = setup(t);
      const fixtures = rules.map((rule) => ({ reproduce: options.fixture.reproduce, ...rule }));
      const delivery = { ...options, fixtures };
      assert.equal(await reconcile(delivery), "hold");
      assert.equal(await reconcile(delivery), "duplicate");
      assert.deepEqual(options.calls, []);
    });
  }
});

test("changing a pending report cannot bind another report's proof to it", async (t) => {
  for (const useRules of [false, true]) {
    const options = setup(t);
    const pending = { ...report, text: "Unapproved report" };
    const fixtures = useRules
      ? [{ ...options.fixture, matches: (text) => text === report.text }]
      : options.fixtures;
    const result = reconcile({ ...options, fixtures, report: pending });
    pending.text = report.text;
    assert.equal(await result, "hold");
    assert.deepEqual(options.calls, []);
    assert.equal(await reconcile(options), "conflict");
  }
});

test("an invalid matcher result cannot start a lazy job", async (t) => {
  const options = setup(t);
  const job = new Proxy(
    {},
    {
      get: (_, key) => (key === "then" ? () => options.fixture.reproduce() : undefined),
    },
  );
  const fixtures = [{ ...options.fixture, matches: () => job }];
  assert.equal(await reconcile({ ...options, fixtures }), "hold");
  assert.deepEqual(options.calls, []);
});

test("a failed exact lookup leaves the report eligible after a host correction", async (t) => {
  const options = setup(t);
  await assert.rejects(reconcile({ ...options, fixtures: undefined }), TypeError);
  assert.equal(await reconcile(options), "verified");
  assert.deepEqual(options.calls, [[]]);
});

test("a late human claim or failed evidence check cannot produce verified proof", async (t) => {
  for (const reason of ["owner", "error", "bad-digest"]) {
    const o = setup(t);
    if (reason === "bad-digest") o.fixture.reproduce = async () => ({ verified: true, sha256: "" });
    o.readThread = async () => {
      const snapshot = thread();
      if (o.calls.length) {
        if (reason === "error") throw new Error("lost access");
        snapshot.replies.push({ text: "I will fix it" });
      }
      return snapshot;
    };
    assert.equal(await reconcile(o), "hold");
    assert.equal(await reconcile(o), "duplicate");
  }
});

test("a signal during catch-up survives delayed delivery and a temporary read error", async (t) => {
  const options = setup(t),
    stop = new AbortController(),
    results = [];
  let wake,
    scans = 0,
    closed = false;
  await observe({
    ...options,
    signal: stop.signal,
    subscribe: async (f) => {
      wake = f;
      return async () => {
        closed = true;
      };
    },
    discover: async () => {
      scans++;
      if (scans === 1) {
        wake();
        wake();
        return { reports: [], pending: true };
      }
      return { reports: [report], pending: false };
    },
    readThread: async () => {
      if (scans === 2) {
        wake();
        throw Error("offline");
      }
      return thread();
    },
    onResult: (state) => {
      results.push(state);
      if (state === "verified") stop.abort();
    },
  });
  assert.deepEqual(results, ["read-error", "verified"]);
  assert.equal(scans, 3);
  assert.equal(options.calls.length, 1);
  assert(closed);
});

test("discovery admits only a single accepted team reply to the parent run", async () => {
  const config = {
    provider: "chat",
    botId: "bot",
    senderId: "human",
    workspaceId: "team",
    conversationId: "room",
    prefix: "@bot ",
    since: new Date(0),
    isRoot: (id, root) => id === root,
    lane: (root) => `room/${root}`,
  };
  const run = {
    id: "run",
    trigger: "messaging",
    status: "completed",
    botId: "bot",
    messagingMirroredAt: new Date(0),
  };
  const event = {
    providerEventId: "parent",
    replyThreadId: "parent",
    content: report.text,
    status: "delivered",
    run,
  };
  const out = {
    provider: "chat",
    kind: "team",
    status: "sent",
    threadId: "room/parent",
    deliveryStatus: "accepted",
    providerHandle: "sent-1",
    body: report.body,
  };
  const discover = (events, sends) =>
    discoverReplies(
      {
        externalMessage: { findMany: async () => events },
        message: { findMany: async () => [{ id: "msg" }] },
        messagingOutbound: { findMany: async () => sends },
      },
      config,
    );
  assert.deepEqual(await discover([event], [out]), { reports: [report], pending: false });
  assert.deepEqual(await discover([event], [{ ...out, providerHandle: null }]), {
    reports: [],
    pending: true,
  });
  for (const change of [
    { providerEventId: "follow-up" },
    { content: "other" },
    { run: { ...run, botId: "other" } },
    { run: { ...run, trigger: "helper_result" } },
  ]) {
    assert.deepEqual((await discover([{ ...event, ...change }], [out])).reports, []);
  }
  for (const sends of [
    [out, out],
    [{ ...out, deliveryStatus: "failed" }],
    [{ ...out, threadId: "room/other" }],
    [{ ...out, provider: "other" }],
  ]) {
    assert.deepEqual((await discover([event], sends)).reports, []);
  }
  await assert.rejects(discover(Array(101).fill(event), [out]), /Narrow/);
});

test("a shutdown during verification leaves the job eligible for restart", async (t) => {
  const options = setup(t);
  const stop = new AbortController();
  const state = await reconcile({
    ...options,
    signal: stop.signal,
    readThread: async () => {
      stop.abort();
      return thread();
    },
  });
  assert.equal(state, "cancelled");
  assert.equal(options.calls.length, 0);
  assert.equal(await reconcile(options), "verified");
});

test("pending delivery is checked again without waiting for another notification", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stop = new AbortController(),
    options = setup(t);
  const results = [];
  let scans = 0;
  const running = observe({
    ...options,
    signal: stop.signal,
    subscribe: async () => async () => {},
    discover: async () =>
      ++scans === 1 ? { reports: [], pending: true } : { reports: [report], pending: false },
    onResult: (state, id) => {
      results.push([state, id]);
      stop.abort();
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1000);
  await running;
  assert.deepEqual(results, [["verified", digest([options.scope, report.root])]]);
  assert.equal(scans, 2);
});

test("only completed pending waits increase the retry delay", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const stop = new AbortController(),
    scans = [];
  let wake;
  const running = observe({
    signal: stop.signal,
    subscribe: async (notify) => {
      wake = notify;
      return async () => {};
    },
    discover: async () => {
      scans.push(Date.now());
      return { reports: [], pending: true };
    },
    onResult: assert.fail,
  });
  const advance = async (elapsedMs) => {
    t.mock.timers.tick(elapsedMs);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await advance(0);
  await advance(100);
  wake();
  await advance(0);
  await advance(1000);
  await advance(100);
  wake();
  await advance(0);
  for (let second = 0; second < 6; second++) await advance(1000);
  stop.abort();
  await running;
  assert.deepEqual(scans, [0, 100, 1100, 1200, 3200, 7200]);
});
