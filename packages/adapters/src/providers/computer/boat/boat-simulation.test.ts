import { FetchError } from "@boatdev/sdk";
import { SandboxProviderAccountError, SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import * as fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deleteUnreferencedMachine } from "../../../computers/sandbox/sandbox-cleanup.js";
import {
  fakeDeadlineSignals,
  MachineRecords,
} from "../../../computers/sandbox/sandbox-test-support.js";
import { createBoatClient } from "./boat-client.js";
import { BoatSandboxProvider } from "./boat-sandbox.js";
import { boatError } from "./boat-sandbox.test-support.js";
import { BoatSimulation, loseReply } from "./boat-simulation.test-support.js";

const request = { botId: "bot", homePath: "/unused" };
const context = {
  botId: request.botId,
  operationId: "test",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

beforeEach(() => {
  vi.useFakeTimers({ fakeNodeBuiltins: true, now: Date.UTC(2026, 0, 1) });
  fakeDeadlineSignals();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function simulation() {
  const api = new BoatSimulation();
  const records = new MachineRecords();
  const restart = () =>
    new BoatSandboxProvider({ apiKey: "test-key", unreferencedMachines: records }, api);
  return { api, records, restart };
}

it("keeps the only disk on node_unreachable and recovers it on a later reconnect", async () => {
  const { api, restart } = simulation();
  const provider = restart();
  const original = await provider.provision(request, context);
  const { id } = original;
  const reconnect = { ...request, providerKind: "boat", providerRef: id };
  await provider.writeFile(original, { path: "work", content: Buffer.from("saved") }, context);
  api.fail(id);
  api.next("recover", {
    before: () => {
      throw boatError(409, "node_unreachable", "Node unreachable");
    },
  });
  const refusal = await provider.provision(reconnect, context).catch((error: unknown) => error);
  // An unreachable node is an outage: the run waits it out instead of spending its attempts.
  expect(refusal).toBeInstanceOf(SandboxUnresponsiveError);
  expect((refusal as Error).cause).toMatchObject({ code: "node_unreachable" });
  expect(api.state(id)).toBe("error");
  const worker = restart();
  const resumed = worker.provision(reconnect, context);
  await vi.advanceTimersByTimeAsync(1000);
  const computer = await resumed;
  expect(computer.id).toBe(id);
  expect(await worker.readFile(computer, "work", context)).toEqual(
    Uint8Array.from(Buffer.from("saved")),
  );
  expect(api.creates).toHaveLength(1);
});

it("does not allocate on a billing refusal and releases the shared start for a later attempt", async () => {
  const { api, restart } = simulation();
  const provider = restart();
  api.next("create", {
    before: () => {
      throw boatError(402, "payment_required", "Payment required");
    },
  });
  const start = () => provider.provision(request, context);
  await Promise.all(
    [start(), start()].map((p) => expect(p).rejects.toBeInstanceOf(SandboxProviderAccountError)),
  );
  expect(api.creates).toHaveLength(0);
  await start();
  expect(api.creates).toHaveLength(1);
});

it.each(["lost", "gateway", "in progress"])(
  "recovers a keyed create after a %s reply",
  async (failure) => {
    const { api, restart, records } = simulation();
    api.next("create", {
      after: () => {
        if (failure === "lost") loseReply();
        if (failure === "gateway") throw boatError(502, "bad_gateway", "No reply");
        throw boatError(409, "idempotency_in_progress", "Still creating");
      },
    });
    const pending = restart().provision(request, context);
    await vi.advanceTimersByTimeAsync(1000);
    const { id } = await pending;
    expect(api.events.filter((e) => e.operation === "create" && e.phase === "before")).toHaveLength(
      2,
    );
    expect(api.creates).toHaveLength(1);
    expect([...records.due.keys()]).toEqual([id]);
  },
);

it("does not resubmit a conflicting key or change it to bypass a refusal", async () => {
  const { api, restart } = simulation();
  api.next("create", {
    before: () => {
      throw boatError(409, "idempotency_key_reused", "Different request");
    },
  });
  await expect(restart().provision(request, context)).rejects.toMatchObject({
    code: "idempotency_key_reused",
  });
  expect(api.creates).toHaveLength(0);
});

function unsent(): never {
  throw new FetchError(
    Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }),
    "connection failed",
  );
}

it("executes a command at most once across every pair of delivery outcomes", async () => {
  const outcomes = ["unsent", "lost", "ok"] as const;
  for (const first of outcomes)
    for (const second of outcomes) {
      const api = new BoatSimulation();
      const client = createBoatClient({ apiKey: "test-key" }, api);
      const { sandbox } = await client.create();
      for (const outcome of [first, second])
        api.next(
          "command",
          outcome === "unsent"
            ? { before: unsent }
            : outcome === "lost"
              ? { after: loseReply }
              : {},
        );
      const start = Date.now();
      const pending = client.command({
        sandboxId: sandbox.id,
        commandRequest: { command: "echo once", detached: true },
      });
      const final = first === "unsent" ? second : first;
      const checked =
        final === "ok"
          ? expect(pending).resolves.toMatchObject({ processId: 1 })
          : expect(pending).rejects.toBeInstanceOf(SandboxUnresponsiveError);
      await vi.advanceTimersByTimeAsync(1000);
      await checked;
      const events = api.events.filter((e) => e.operation === "command");
      expect(events.filter((e) => e.phase === "before").map((e) => e.at - start)).toEqual(
        first === "unsent" ? [0, 1000] : [0],
      );
      expect(events.filter((e) => e.phase === "after")).toHaveLength(final === "unsent" ? 0 : 1);
    }
});

function cleanup({ records, restart }: ReturnType<typeof simulation>, id: string) {
  const record = records.due.get(id);
  if (!record) throw new Error("Missing cleanup record");
  const { machine } = record;
  const worker = restart();
  return deleteUnreferencedMachine(records, machine, (signal) =>
    worker.deleteMachine(machine, signal),
  );
}

function refuseDelete(): never {
  throw boatError(503, "unavailable", "Try later");
}

it("retains the backup until deletion is acknowledged across all four cleanup attempts", async () => {
  // Each attempt can fail before deletion, lose the reply, or succeed. Stop on first ack.
  const effects = [{ before: refuseDelete }, { after: loseReply }, {}];
  for (let schedule = 0; schedule < 3 ** 4; schedule++) {
    const sim = simulation();
    const { api, records, restart } = sim;
    const { id } = await restart().provision(request, context);
    const plan = Array.from({ length: 4 }, (_, i) => effects[Math.floor(schedule / 3 ** i) % 3]!);
    const ack = plan.findIndex((step) => !step.before && !step.after);
    for (const step of plan) api.next("deleteSandbox", step);
    const pending = cleanup(sim, id);
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    expect(
      api.events.filter((e) => e.operation === "deleteSandbox" && e.phase === "before"),
      String(schedule),
    ).toHaveLength(ack < 0 ? 4 : ack + 1);
    expect(records.due.has(id)).toBe(ack < 0);
    expect(api.state(id)).toBe(plan.every((step) => step.before) ? "ready" : undefined);
    if (ack < 0) {
      expect(records.dueIn()[0]?.dueInMs).toBeLessThanOrEqual(0);
      await cleanup(sim, id);
      expect(records.due.size).toBe(0);
      expect(api.state(id)).toBeUndefined();
    }
    vi.clearAllTimers();
  }
});

type Action =
  | "restart"
  | "unsent"
  | "lost"
  | "recover"
  | "resumeFailed"
  | "replace"
  | { hold: "before" | "after"; release: "early" | "duringRetry" | "late" };

const action: fc.Arbitrary<Action> = fc.oneof(
  fc.constantFrom("restart", "unsent", "lost", "recover", "resumeFailed", "replace"),
  fc.record({
    hold: fc.constantFrom("before", "after"),
    release: fc.constantFrom("early", "duringRetry", "late"),
  }),
);

async function runScenario(steps: Action[]) {
  vi.clearAllTimers();
  vi.setSystemTime(Date.UTC(2026, 0, 1));
  const sim = simulation();
  const { api, records, restart } = sim;
  let provider = restart();
  let current = await provider.provision(request, context);
  const allocated = new Set([current.id]);
  for (const step of steps) {
    const old = current.id;
    const reconnect = () =>
      provider.provision({ ...request, providerKind: "boat", providerRef: old }, context);
    if (step === "restart") {
      provider = restart();
      current = await reconnect();
    } else if (step === "replace" || typeof step === "object") {
      // This start was abandoned before publication. Only its machine is eligible for cleanup.
      const gate = typeof step === "object" ? api.hold("deleteSandbox", step.hold) : undefined;
      const deletes = () =>
        api.events.filter((e) => e.operation === "deleteSandbox" && e.phase === "before").length;
      const previous = deletes();
      const removing = cleanup(sim, old);
      if (gate) await gate.reached;
      provider = restart();
      if (typeof step === "object" && step.release === "early") gate?.release();
      if (step === "replace") api.incompleteCreateResponses = 1;
      const creating = Promise.all([
        provider.provision(request, context),
        provider.provision(request, context),
      ]);
      await vi.advanceTimersByTimeAsync(1000);
      const [next, shared] = await creating;
      expect(next.id).toBe(shared.id);
      expect(allocated.has(next.id)).toBe(false);
      allocated.add(next.id);
      current = next;
      if (typeof step === "object" && step.release !== "early") {
        await vi.advanceTimersByTimeAsync(9000);
        if (step.release === "duringRetry") gate?.release();
        await vi.advanceTimersByTimeAsync(2000);
      }
      await removing;
      expect(deletes() - previous).toBe(
        typeof step === "object" && step.release !== "early" ? 2 : 1,
      );
      if (typeof step === "object" && step.release === "late") gate?.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.state(old)).toBeUndefined();
    } else {
      if (step === "recover") api.fail(old);
      else {
        api.setState(old, "archived");
        if (step === "resumeFailed") {
          for (let i = 0; i < 2; i++)
            api.next("resume", {
              before: () => {
                throw boatError(502, "bad_gateway", "Cannot reach machine");
              },
            });
          const refused = expect(reconnect()).rejects.toBeInstanceOf(SandboxUnresponsiveError);
          await vi.advanceTimersByTimeAsync(2000);
          await refused;
          expect(api.state(old)).toBe("archived");
          provider = restart();
        } else api.next("resume", step === "lost" ? { after: loseReply } : { before: unsent });
      }
      const resuming = reconnect();
      await vi.advanceTimersByTimeAsync(2000);
      current = await resuming;
      expect(current.id).toBe(old);
    }
    expect(api.state(current.id)).toBe("ready");
    expect([...records.due.keys()]).toEqual([current.id]);
    expect(api.creates).toHaveLength(allocated.size);
  }
  await cleanup(sim, current.id);
  expect(records.due.size).toBe(0);
  for (const id of allocated) expect(api.state(id)).toBeUndefined();
}

it("shares a replacement through incomplete create replay and a subsequent cleanup", async () => {
  await runScenario(["replace", { hold: "before", release: "early" }]);
});

it("tracks every known allocation through failed starts, restarts and late deletes", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(action, { minLength: 1, maxLength: 12 }), runScenario),
    {
      seed: Number(process.env.BOAT_SEED ?? 20261227),
      path: process.env.BOAT_PATH,
      numRuns: Number(process.env.BOAT_RUNS ?? 100),
    },
  );
});
