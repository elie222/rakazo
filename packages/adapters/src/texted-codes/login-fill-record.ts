import type { LabFeature } from "@rakazo/contracts";
import { hasLab, resolveLabs } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { FILL_TO_CODE_CARD_MS } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { MAX_ACTIONS_PER_CALL } from "../runs/turn/tool-loop.js";

/**
 * What a texted code may follow, recorded only while the run's user has a texted-code relay paired
 * and texted codes on in Labs: a
 * saved login typed on its exact origin, every field of it, and the kind of each step the bot asked
 * the page for from then on (never what a step typed). A site that asks for the username on one page
 * and the password on the next is typed over several calls, so their fields count together when the
 * same run typed them on the same origin within five minutes.
 */

/** Longer than any card can follow a login: older records are deleted when the next is made. */
const LOGIN_RECORD_RETENTION_MS = 60 * 60_000;

/** A `type` step that is only a line break, which the page takes as pressing Enter. */
const ENTER_ONLY = new Set(["\n", "\r\n", "\r"]);

/** A step as the adjacency check reads it: its kind, or `enter` for a step that only presses Enter. */
function stepKind(step: unknown): string {
  if (typeof step !== "object" || step === null) return "";
  const kind = "kind" in step && typeof step.kind === "string" ? step.kind : "";
  const text = "text" in step ? step.text : undefined;
  return kind === "type" && typeof text === "string" && ENTER_ONLY.has(text) ? "enter" : kind;
}

export type ResolvedLoginStep = {
  origin: string;
  index: number;
  used?: { id: string; kind: string };
  filled?: { label: string; labels: string[] };
};

type RecordDb = Pick<
  PrismaClient,
  "textedCodeRelay" | "user" | "runLoginFill" | "runBrowserAct" | "bot"
>;

/**
 * After one browser_act call: records each saved login whose steps the page completed, and
 * whether, with the run's earlier fills of it, every field is now typed; then the call's step kinds
 * while a fill in this run may still let a code follow. `filledAt` is taken before the page is
 * asked anything, so it is earlier than any text a click in the same call sets off.
 */
export async function recordLoginFills(
  prisma: RecordDb,
  run: { id: string; userId: string; spaceId: string; botId: string },
  call: { actions: unknown; executionId: string; filledAt: Date },
  steps: readonly ResolvedLoginStep[],
  result: unknown,
  /** Labs features the deployment turns on for everyone. */
  deploymentLabs?: readonly LabFeature[],
): Promise<void> {
  await bestEffort(
    "record a login fill for texted codes",
    (async () => {
      const relay = await prisma.textedCodeRelay.findUnique({
        where: { userId: run.userId },
        select: { revokedAt: true },
      });
      if (!relay || relay.revokedAt) return;
      const user = await prisma.user.findUnique({
        where: { id: run.userId },
        select: { labs: true },
      });
      if (!hasLab(resolveLabs(user?.labs, deploymentLabs), "texted_codes")) return;
      const bot = await prisma.bot.findUnique({
        where: { id: run.botId },
        select: { computerId: true },
      });
      const computerId = bot?.computerId ?? null;
      const before = new Date(call.filledAt.getTime() - LOGIN_RECORD_RETENTION_MS);
      await prisma.runLoginFill.deleteMany({
        where: { userId: run.userId, filledAt: { lt: before } },
      });
      await prisma.runBrowserAct.deleteMany({ where: { userId: run.userId, at: { lt: before } } });
      await recordFills(prisma, run, call, computerId, steps, result);
      await recordAct(prisma, run, call, computerId);
    })(),
  );
}

async function recordFills(
  prisma: RecordDb,
  run: { id: string; userId: string; spaceId: string },
  call: { executionId: string; filledAt: Date },
  computerId: string | null,
  steps: readonly ResolvedLoginStep[],
  result: unknown,
) {
  const completed =
    typeof result === "object" && result !== null && "completed" in result
      ? result.completed
      : undefined;
  if (typeof completed !== "number") return;
  const logins = new Map<
    string,
    { id: string; origin: string; labels: string[]; typed: Set<string> }
  >();
  for (const step of steps) {
    if (step.index >= completed || step.used?.kind !== "login" || !step.filled) continue;
    const key = `${step.used.id}\n${step.origin}`;
    const entry = logins.get(key) ?? {
      id: step.used.id,
      origin: step.origin,
      labels: step.filled.labels,
      typed: new Set<string>(),
    };
    entry.typed.add(step.filled.label);
    logins.set(key, entry);
  }
  for (const login of logins.values()) {
    const covered = new Set(login.typed);
    const combinedFrom: string[] = [];
    if (!login.labels.every((label) => covered.has(label))) {
      // This run's earlier fills of the login on this origin since its last complete one: a
      // complete fill takes the fills it was made of, so the next one needs new ones.
      const earlier = await prisma.runLoginFill.findMany({
        where: {
          runId: run.id,
          vaultCredentialId: login.id,
          origin: login.origin,
          filledAt: {
            gte: new Date(call.filledAt.getTime() - FILL_TO_CODE_CARD_MS),
            lt: call.filledAt,
          },
        },
        orderBy: { filledAt: "asc" },
        select: { fields: true, complete: true, executionId: true },
      });
      for (const fill of earlier.slice(earlier.findLastIndex((entry) => entry.complete) + 1)) {
        combinedFrom.push(fill.executionId);
        for (const label of fill.fields) covered.add(label);
      }
    }
    await prisma.runLoginFill.create({
      data: {
        runId: run.id,
        userId: run.userId,
        spaceId: run.spaceId,
        vaultCredentialId: login.id,
        origin: login.origin,
        filledAt: call.filledAt,
        executionId: call.executionId,
        combinedFrom,
        computerId,
        fields: [...login.typed],
        complete: login.labels.every((label) => covered.has(label)),
      },
    });
  }
}

/** As asked, not as done: a step the page refused still counts. */
async function recordAct(
  prisma: RecordDb,
  run: { id: string; userId: string; spaceId: string },
  call: { actions: unknown; executionId: string; filledAt: Date },
  computerId: string | null,
) {
  const live = await prisma.runLoginFill.findFirst({
    where: {
      runId: run.id,
      consumedAt: null,
      filledAt: { gte: new Date(call.filledAt.getTime() - FILL_TO_CODE_CARD_MS) },
    },
    select: { id: true },
  });
  if (!live) return;
  // A longer call ran nothing; one step over the limit is still more than a code may follow.
  const actions = Array.isArray(call.actions)
    ? call.actions.slice(0, MAX_ACTIONS_PER_CALL + 1)
    : [];
  await prisma.runBrowserAct.create({
    data: {
      runId: run.id,
      userId: run.userId,
      spaceId: run.spaceId,
      executionId: call.executionId,
      computerId,
      kinds: actions.length ? actions.map(stepKind) : ["none"],
      at: call.filledAt,
    },
  });
}
