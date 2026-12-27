import type { OutboxEvent } from "@rakazo/core";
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
import { expect, it, vi } from "vitest";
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
type Attempt = SendAttempt & { id: number };

function entries(table: Value | undefined) {
  if (typeof table !== "object" || table.kind !== "Function") throw new Error("Missing outbox");
  return table.range.flatMap((row) => {
    return field(row, "present")
      ? [{ state: field(row, "state"), clientNonce: String(field(row, "nonce")) }]
      : [];
  });
}

function observe(attempts: readonly SendAttempt[]) {
  return attempts.map(({ state, clientNonce }) => ({ state, clientNonce }));
}

async function retryTraces() {
  const graph = await modelGraph("outbox", { Messages: "{1}", MaxSession: "1" });
  const traces: Step[][] = [];
  // Keep distinct histories even when they converge. Follow the first committed
  // request until its next dispatch, before any receipt or echo reaches the client.
  function visit(node: Step, path: Step[]) {
    const committed = path.some((step) => step.action === "ServerAccept");
    for (const step of graph.next(node)) {
      if (step.action === "DeliverEcho" || step.action === "ReceiveAck") continue;
      if (!committed && (step.action === "LoseAck" || step.action === "AppRestart")) continue;
      if (step.action === "LoseAck" && path.at(-1)?.action !== "ServerAccept") continue;
      const next = [...path, step];
      if (committed && step.action === "Dispatch(1)") traces.push(next);
      else visit(step, next);
    }
  }
  visit(graph.initial(), []);

  return traces;
}

function replay(trace: Step[]) {
  files.clear();
  let current = createOutboxState<Attempt>();
  function apply(event: OutboxEvent<Attempt>) {
    const { state, effects } = reduceOutbox(current, event);
    current = state;
    if (effects.some((effect) => effect.type === "persist"))
      outboxDisk.save(waitingOutboxAttempts(state));
    return effects;
  }
  apply({ type: "restore-succeeded", loaded: [] });
  apply({ type: "screen-mounted", threadKey: "thread" });
  apply({ type: "confirm-echoes", threadKey: "thread", seqs: [] });
  let currentScope = scope;
  let dispatchedScope = scope;
  const durableNonces = new Map<number, string>();
  const actions: string[] = [];
  for (const { action, state } of trace) {
    actions.push(action);
    const context = actions.join(" → ");
    const id = action.endsWith("(2)") ? 2 : 1;
    switch (action.split("(")[0]) {
      case "Enqueue": {
        const attempt: Attempt = {
          ...scope,
          id,
          session: current.session,
          state: "queued",
          clientNonce: String(id),
          artifactIds: new Map(),
          payload: {
            originThreadKey: "thread",
            displayText: "Hello",
            replyPreview: null,
            reroutedToGroup: false,
            plan: resolveComposerSendPlan({ text: "Hello", mentions: [], hasAttachments: false }),
            attachments: [],
          },
        };
        expect(outboxDisk.admit(attempt)).toBe(true);
        apply({ type: "enqueue", attempt, scope, force: false });
        break;
      }
      case "Dispatch": {
        dispatchedScope = currentScope;
        const effects = apply({
          type: "dispatch-next",
          scope: currentScope,
          serverReachable: true,
          allowUnreachable: false,
          hasMemoryOnly: false,
        });
        if (durableNonces.has(id))
          expect(current.attempts.find((a) => a.id === id)?.clientNonce, context).toBe(
            durableNonces.get(id),
          );
        expect(effects, context).toContainEqual({
          type: "deliver",
          attemptId: id,
          dispatchedScope,
        });
        break;
      }
      case "ServerAccept": {
        const pending = current.attempts.find((a) => a.state === "pending")!;
        const row = field(state.serverMsgs, pending.id);
        expect(field(row, "msg"), context).toBe(pending.id);
        const nonce = String(field(row, "nonce"));
        expect(pending.clientNonce, context).toBe(nonce);
        durableNonces.set(pending.id, nonce);
        break;
      }
      case "SessionSwitch":
        currentScope = { ...scope };
        break;
      case "ReceiveAck": {
        const pending = current.attempts.find((a) => a.state === "pending")!;
        apply({
          type: "dispatch-accepted",
          attemptId: pending.id,
          seq: Number(field(field(state.serverMsgs, pending.id), "seq")),
          currentScope,
          dispatchedScope,
        });
        break;
      }
      case "DeliverEcho": {
        const echoes = state.echoes;
        if (typeof echoes !== "object" || echoes.kind !== "Set") throw new Error(context);
        const seqs = echoes.elements.map(Number);
        apply({ type: "confirm-echoes", threadKey: "thread", seqs });
        const messages = seqs.map((seq) => ({
          id: String(seq),
          role: "user" as const,
          seq,
          blocks: [{ kind: "text" as const, text: "Hello" }],
        }));
        const unmatched = unmatchedSends(
          messages,
          current.attempts,
          undefined,
          (a) => a.payload.displayText,
        );
        expect(messages.length + unmatched.length, context).toBe(2);
        break;
      }
      case "LoseAck":
        apply({
          type: "dispatch-failed",
          attemptId: 1,
          currentScope: scope,
          dispatchedScope: scope,
          outcome: "fail",
          errorText: "Lost receipt",
          imageConfirmation: false,
        });
        break;
      case "UserRetry":
        apply({ type: "enqueue", attempt: current.attempts[0]!, scope, force: true });
        break;
      case "AppRestart":
        current = createOutboxState<Attempt>();
        break;
      case "RestoreFromDisk":
        apply({
          type: "restore-succeeded",
          loaded: outboxDisk.load(current.session, scope).map((attempt) => ({ ...attempt, id: 1 })),
        });
        break;
      default:
        throw new Error(context);
    }
    expect(current.restore, context).toBe(state.restore);
    expect(observe(current.attempts), context).toEqual(entries(state.queue));
    expect(observe(outboxDisk.load(current.session, scope)), context).toEqual(entries(state.disk));
  }
}

it("preserves the durable nonce on redispatch after lost receipts and restarts (OneDurableMessagePerNonce)", async () => {
  const traces = await retryTraces();
  const paths = traces.map((trace) => trace.map((step) => step.action).join(" "));
  expect(paths).toContain(
    "Enqueue(1) Dispatch(1) ServerAccept LoseAck AppRestart RestoreFromDisk UserRetry(1) Dispatch(1)",
  );
  expect(paths).toContain(
    "Enqueue(1) Dispatch(1) ServerAccept AppRestart RestoreFromDisk Dispatch(1)",
  );
  for (const trace of traces) replay(trace);
});

it("requeues stale receipts and keeps identical sends visible in either echo order", async () => {
  const graph = await modelGraph("outbox", { MaxFaults: "0" });
  function path(...actions: string[]) {
    let step = graph.initial();
    return actions.map((action) => {
      step = graph.follow(step, action);
      return step;
    });
  }
  replay(
    path(
      "Enqueue(1)",
      "Dispatch(1)",
      "ServerAccept",
      "SessionSwitch",
      "ReceiveAck",
      "Dispatch(1)",
      "ServerAccept",
      "ReceiveAck",
    ),
  );
  const both = path(
    "Enqueue(1)",
    "Enqueue(2)",
    "Dispatch(1)",
    "ServerAccept",
    "ReceiveAck",
    "Dispatch(2)",
    "ServerAccept",
  );
  const firstEchoes = graph.next(both.at(-1)!).filter((step) => step.action === "DeliverEcho");
  expect(firstEchoes).toHaveLength(2);
  for (const echo of firstEchoes) {
    const ack = graph.follow(echo, "ReceiveAck");
    replay([...both, echo, ack, graph.follow(ack, "DeliverEcho")]);
  }
});
