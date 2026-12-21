import type { AgentRuntime } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { storedMessageBlocks } from "@rakazo/db";
import { EvalFailure } from "../../grading.js";
import type { EvalApp } from "../../runner.js";
import type { RoutingPlan, RoutingStep, RoutingTurn } from "./score.js";

type SettledRun = {
  id: string;
  botId: string;
  trigger: string;
  status: string;
  sourceMessageId: string | null;
};

type Db = EvalApp["prisma"];

export type RoutingBinding = RoutingPlan & {
  fleetManagement?: true;
  configure?: (context: {
    db: Db;
    team: ReadonlyMap<string, string>;
    changes: NonNullable<RoutingTurn["changes"]>;
    call: <T>(procedure: string, input: unknown) => Promise<T>;
  }) => Promise<RoutingStep["changes"]>;
  receipts: (context: {
    db: Db;
    role: (id?: string | null) => string;
    runIds: string[];
    inbox: Array<{
      target: string | null;
      nonce: string | null;
      blocks: MessageBlock[];
      triggers: string[];
    }>;
  }) => RoutingStep["deliveries"] | Promise<RoutingStep["deliveries"]>;
};

/** Suppress receiver inference only. The executor still delivers and wakes each teammate. */
export class RoutingObserver {
  readonly team = new Map<string, string>();
  readonly steps: RoutingStep[] = [];
  readonly observedRuns: string[] = [];
  private readonly observedMessages = new Set<string>();
  private readonly silentRuns = new Set<string>();
  private changes: RoutingStep["changes"] = [];
  private started = 0;
  private wrapped = false;

  constructor(private readonly plan: RoutingBinding) {}

  senderOnly(
    runtime: AgentRuntime,
    isInput: (botId: string, runId: string) => Promise<boolean>,
  ): AgentRuntime {
    this.wrapped = true;
    const silent = this.silentRuns;
    return {
      describe: () => runtime.describe(),
      abort: (id) => runtime.abort(id),
      async *run(request, context) {
        if (await isInput(request.botId, request.runId)) {
          yield* runtime.run(request, context);
          return;
        }
        silent.add(request.runId);
        yield { type: "done" };
      },
    };
  }

  get teamIds() {
    return [...this.team.keys()];
  }

  async prepare(db: EvalApp["prisma"], canDrain: boolean) {
    if (!this.wrapped || !canDrain)
      throw new EvalFailure(
        "harness",
        "Routing requires sender-only inference and executor draining",
      );
    // Exclude aborted creation runs. Adjacent turns can share a timestamp.
    const previous = await db.run.findMany({
      where: { botId: { in: this.teamIds } },
      select: { id: true },
    });
    this.observedRuns.push(...previous.map((run) => run.id));
  }

  async begin(
    index: number,
    db: EvalApp["prisma"],
    call: <T>(procedure: string, input: unknown) => Promise<T>,
  ) {
    this.changes = this.plan.configure
      ? await this.plan.configure({
          db,
          team: this.team,
          changes: this.plan.turns[index]!.changes ?? [],
          call,
        })
      : [];
    this.started = performance.now();
  }

  async record(db: EvalApp["prisma"], settled: SettledRun[]) {
    const elapsedMs = Math.round(performance.now() - this.started);
    const role = (id?: string | null) => (id && this.team.get(id)) || "other";
    this.observedRuns.push(...settled.map((r) => r.id));
    // A message can be stored without starting a run. Inspect the inbox independently.
    const inbox = await db.message.findMany({
      where: {
        thread: { botId: { in: this.teamIds } },
        role: "user",
        id: { notIn: [...this.observedMessages] },
      },
      select: { id: true, blocks: true, clientNonce: true, thread: { select: { botId: true } } },
    });
    const deliveries = await this.plan.receipts({
      db,
      role,
      runIds: settled.map((r) => r.id),
      inbox: inbox.map((message) => {
        this.observedMessages.add(message.id);
        const target = message.thread.botId;
        const triggers = settled
          .filter(
            (r) =>
              r.sourceMessageId === message.id && r.botId === target && this.silentRuns.has(r.id),
          )
          .map((r) => r.trigger);
        return {
          target,
          nonce: message.clientNonce,
          blocks: storedMessageBlocks(message),
          triggers,
        };
      }),
    });
    this.steps.push({
      elapsedMs,
      changes: this.changes,
      deliveries,
      runs: settled.map((run) => ({
        bot: role(run.botId),
        trigger: run.trigger,
        status: run.status,
        silent: this.silentRuns.has(run.id),
      })),
    });
  }
}
