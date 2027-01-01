import assert from "node:assert/strict";
import type { OutboxEvent, OutboxState } from "@rakazo/core";
import {
  createOutboxState,
  reduceOutbox,
  resolveComposerSendPlan,
  unmatchedSends,
  waitingOutboxAttempts,
} from "@rakazo/core";
import type { Step } from "@rakazo/core/node/test-model";
import { field, modelGraph } from "@rakazo/core/node/test-model";
import type { Value } from "tla-ts";
import { it, vi } from "vitest";
import { outboxDisk } from "./outbox-disk";
import { files } from "./outbox-disk.test-support";
import type { SendAttempt } from "./thread-feedback";

vi.mock("expo-file-system", () => import("./outbox-disk.test-support"));

const scope = {
  apiBase: "https://example.test",
  userId: "user",
  spaceId: "space",
  cacheSession: "session",
};
const threadKey = "thread";
type Attempt = SendAttempt & { id: number };
type Snapshot = { outbox: OutboxState<Attempt>; disk: Map<string, string> };

function members(value: Value | undefined) {
  assert(typeof value === "object" && value.kind === "Set");
  return value.elements;
}

function rows(value: Value | undefined) {
  assert(typeof value === "object" && value.kind === "Function");
  return value.range;
}

// An RPC may outlive a restart. Match the request removed by the model, not
// the first pending message or its position in the durable transcript.
function completedRequest(from: Step, to: Step) {
  const remaining = members(to.state.inFlight);
  const removed = members(from.state.inFlight).filter(
    (req) =>
      !remaining.some((other) =>
        ["msg", "nonce", "dispatchSession", "responseSeq"].every(
          (key) => field(req, key) === field(other, key),
        ),
      ),
  );
  assert.equal(removed.length, 1);
  return removed[0]!;
}

function advance(snapshot: Snapshot, from: Step, to: Step): Snapshot {
  files.clear();
  for (const [path, data] of snapshot.disk) files.set(path, data);
  let current = snapshot.outbox;
  function apply(event: OutboxEvent<Attempt>) {
    const { state, effects } = reduceOutbox(current, event);
    current = state;
    if (effects.some((e) => e.type === "persist")) outboxDisk.save(waitingOutboxAttempts(state));
    return effects;
  }
  const [action, arg] = to.action.split("(");
  const id = Number.parseInt(arg ?? "", 10);
  switch (action) {
    case "Enqueue": {
      const attempt: Attempt = {
        ...scope,
        id,
        session: current.session,
        state: "queued",
        clientNonce: String(id),
        artifactIds: new Map(),
        payload: {
          originThreadKey: threadKey,
          displayText: "Hello",
          replyPreview: null,
          reroutedToGroup: false,
          plan: resolveComposerSendPlan({ text: "Hello", mentions: [], hasAttachments: false }),
          attachments: [],
        },
      };
      assert(outboxDisk.admit(attempt));
      apply({ type: "enqueue", attempt, scope, force: false });
      break;
    }
    case "UserRetry":
      apply({
        type: "enqueue",
        attempt: current.attempts.find((a) => a.id === id)!,
        scope,
        force: true,
      });
      break;
    case "Dispatch": {
      const effects = apply({
        type: "dispatch-next",
        scope,
        serverReachable: true,
        allowUnreachable: false,
        hasMemoryOnly: false,
      });
      assert.deepEqual(
        effects.find((e) => e.type === "deliver"),
        { type: "deliver", attemptId: id, dispatchedScope: scope },
      );
      break;
    }
    case "ReceiveAck":
    case "LoseAck": {
      const req = completedRequest(from, to);
      const attemptId = Number(field(req, "msg"));
      // A callback for a request without a pending send has no live recipient.
      if (!current.attempts.some((a) => a.id === attemptId && a.state === "pending")) break;
      const stale = field(req, "dispatchSession") !== from.state.session;
      const receipt = {
        attemptId,
        currentScope: scope,
        dispatchedScope: stale ? { ...scope } : scope,
      };
      if (action === "ReceiveAck") {
        const effects = apply({
          type: "dispatch-accepted",
          ...receipt,
          seq: Number(field(req, "responseSeq")) - 1,
        });
        assert.equal(
          effects.some((e) => e.type === "delivered"),
          !stale,
        );
      } else {
        apply({
          type: "dispatch-failed",
          ...receipt,
          outcome: "fail",
          errorText: "Lost receipt",
          imageConfirmation: false,
        });
      }
      break;
    }
    case "DeliverEcho":
      apply({
        type: "confirm-echoes",
        threadKey,
        seqs: members(to.state.echoes).map((seq) => Number(seq) - 1),
      });
      break;
    case "AppRestart":
      current = createOutboxState<Attempt>();
      break;
    case "RestoreFromDisk":
      apply({
        type: "restore-succeeded",
        loaded: outboxDisk
          .load(current.session, scope)
          .map((a) => ({ ...a, id: Number(a.clientNonce) })),
      });
      apply({ type: "screen-mounted", threadKey });
      break;
    case "ServerAccept":
    case "SessionSwitch":
      // External events. Their effects become observable on the next callback.
      break;
    default:
      throw new Error(to.action);
  }
  const disk = new Map(files);
  checkState(current, to.state);
  return { outbox: current, disk };
}

function checkState(current: OutboxState<Attempt>, state: Step["state"]) {
  assert.equal(current.restore, state.restore);
  for (const [actual, model] of [
    [current.attempts, state.queue],
    [outboxDisk.load(current.session, scope), state.disk],
  ] as const) {
    const expected = rows(model).filter((row) => field(row, "present"));
    assert.equal(actual.length, expected.length);
    actual.forEach((a, i) => {
      assert.equal(a.clientNonce, String(field(expected[i], "nonce")));
      assert.equal(a.state, field(expected[i], "state"));
    });
  }
  const echoes = members(state.echoes).map(Number);
  const messages = echoes.map((seq) => ({
    id: String(seq),
    role: "user" as const,
    seq: seq - 1,
    blocks: [{ kind: "text" as const, text: "Hello" }],
  }));
  const visible = unmatchedSends(
    messages,
    current.attempts,
    undefined,
    (a) => a.payload.displayText,
  );
  for (const a of current.attempts) {
    const row = field(state.queue, a.id);
    // Model sequences start at one. The first real message has sequence zero.
    assert.equal((a.acceptedSeq ?? -1) + 1, field(row, "acceptedSeq"));
    assert.equal(a.afterSeq === undefined ? -1 : a.afterSeq + 1, field(row, "afterSeq"));
  }
  assert.equal(visible.length + echoes.length, state.visible);
  const identified = messages.map((message) => ({
    ...message,
    clientNonce: String(field(state.echoNonces, message.seq + 1)),
  }));
  const unmatched = unmatchedSends(
    identified,
    current.attempts,
    undefined,
    (a) => a.payload.displayText,
  );
  for (const attempt of current.attempts) {
    if (attempt.state !== "pending") continue;
    const echoed = identified.some((message) => message.clientNonce === attempt.clientNonce);
    assert.equal(unmatched.includes(attempt), !echoed);
  }
}

it("matches every bounded outbox transition", async () => {
  const graph = await modelGraph("outbox");
  const initial = graph.initial();
  let outbox = reduceOutbox(createOutboxState<Attempt>(), {
    type: "restore-succeeded",
    loaded: [],
  }).state;
  outbox = reduceOutbox(outbox, { type: "screen-mounted", threadKey }).state;
  outbox = reduceOutbox(outbox, { type: "confirm-echoes", threadKey, seqs: [] }).state;
  // Save one shortest prefix per model state. Check even edges to a previously seen state.
  const seen = new Set([initial.target]);
  const queue = [
    { step: initial, snapshot: { outbox, disk: new Map<string, string>() }, path: "Init" },
  ];
  let count = 0;
  for (const { step, snapshot, path } of queue) {
    for (const next of graph.next(step)) {
      const trace = `${path} → ${next.action}`;
      try {
        const result = advance(snapshot, step, next);
        count++;
        if (!seen.has(next.target)) {
          seen.add(next.target);
          queue.push({ step: next, snapshot: result, path: trace });
        }
      } catch (error) {
        throw new Error(trace, { cause: error });
      }
    }
  }
  assert.equal(seen.size, 6269);
  assert.equal(count, 18459);
}, 15000);
