import { WORKING_RUN_STATUSES } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { FILL_TO_CODE_CARD_MS, memberComputerScopeKey, readJsonColumn } from "@rakazo/db";
import { z } from "zod";

const ToolCallPayload = z.object({ name: z.string(), executionId: z.string() });

/**
 * Login adjacency: a texted code is typed, or offered, only for a card that comes straight after
 * the saved login it follows. Between the browser_act call that completed the login and the
 * request_secret call that opened the card, the bot may only press a couple of buttons (or Enter)
 * and read the page, and nothing else may use its computer. Any typing, any other tool, any
 * navigation, another run on the same computer or a slow card means something happened that the
 * person did not see, so the card is left for them, whatever language the text is in. Built from
 * what the run already records: agent.tool.called events in order, and what each browser_act asked
 * the page to do (run_browser_acts).
 */

/** A card later than this after the login was typed is not part of that sign-in. */
const CODE_CARD_AFTER_FILL_MS = 120_000;
/**
 * Presses allowed after the login until the card: the sign-in button, then a site's choice of where
 * to send the code and its "send code" button.
 */
const MAX_PRESSES_AFTER_LOGIN = 3;
/** Presses allowed between the fields and pages of one login (a "next" button, say). */
const MAX_PRESSES_BETWEEN_PAGES = 2;
/** The only tools a bot may call between the login and the card. There is no wait tool. */
const BETWEEN = new Set(["browser_act", "browser_snapshot"]);
/** A press: a click, or a step that is only the Enter key. */
const PRESSES = new Set(["click", "enter"]);
/** Reading the run's own events from a little early covers the database's clock differing. */
const CLOCK_SLACK_MS = 60_000;
/**
 * Another run's use of the computer this close before the login still counts against it, unless
 * that run had already finished when the login's first call started.
 */
const OTHER_RUN_SLACK_MS = 10_000;
/** Runs that can no longer act (core keeps its own list private). */
const TERMINAL_RUN_STATUSES = ["completed", "failed", "cancelled"];
/**
 * Runs that keep the computer busy by their state alone: in flight (queued and leased too), or
 * handed to the person to drive the computer. A run paused on an unanswered card (waiting_input)
 * does nothing until it is answered or woken, so it does not: once it is, it is queued or leased
 * again, and whatever it does in the window is caught by its calls and acts below.
 */
const BUSY_RUN_STATUSES = [
  ...WORKING_RUN_STATUSES,
  "waiting_takeover",
] as const satisfies readonly string[];

type Db = Pick<
  Prisma.TransactionClient,
  "event" | "runBrowserAct" | "runLoginFill" | "bot" | "run" | "computerExecutionLease" | "computer"
>;

export async function loginAdjacent(
  db: Db,
  fill: {
    runId: string;
    botId: string;
    /** The run's user. */
    userId: string;
    executionId: string;
    /** The saved login typed. */
    vaultCredentialId: string;
    filledAt: Date;
    /** The calls of earlier fills this one completes, for a login typed over several calls. */
    combinedFrom: string[];
    /** The computer the login was typed on. */
    computerId: string | null;
  },
  card: { messageId: string; threadId: string; createdAt: Date },
  /** Up to when other runs are watched for: the code is typed after the card, not with it. */
  now: Date,
): Promise<"adjacency" | "computer_busy" | null> {
  const adjacent = await sameSignIn(db, fill, card);
  if (!adjacent) return "adjacency";
  const busy = await otherRunOnComputer(db, fill, adjacent.loginStart, now);
  return busy === "unknown" ? "adjacency" : busy ? "computer_busy" : null;
}

/** Everything but the computer's other runs: the run's own calls from the login to the card. */
async function sameSignIn(
  db: Db,
  fill: Parameters<typeof loginAdjacent>[1],
  card: Parameters<typeof loginAdjacent>[2],
): Promise<{ loginStart: Date } | null> {
  if (card.createdAt.getTime() - fill.filledAt.getTime() > CODE_CARD_AFTER_FILL_MS) return null;
  // How far back the login's first call may be.
  const searchFrom = new Date(
    fill.filledAt.getTime() - (fill.combinedFrom.length ? FILL_TO_CODE_CARD_MS : 0),
  );
  const opened = await db.event.findFirst({
    where: {
      threadId: card.threadId,
      runId: fill.runId,
      type: "thread.message.created",
      payload: { path: ["messageId"], equals: card.messageId },
    },
    select: { seq: true },
  });
  if (!opened) return null;
  const events = await db.event.findMany({
    where: {
      runId: fill.runId,
      type: "agent.tool.called",
      seq: { lt: opened.seq },
      createdAt: { gte: new Date(searchFrom.getTime() - CLOCK_SLACK_MS) },
    },
    orderBy: { seq: "asc" },
    select: { id: true, payload: true, createdAt: true },
  });
  const recorded = events.map(({ id, payload, createdAt }) => {
    const call = readJsonColumn(
      ToolCallPayload,
      payload ?? {},
      { table: "events", column: "payload", id },
      // No tool has an empty name, so such a call is never one allowed between login and card.
      { fallback: { name: "", executionId: id } },
    );
    return { name: call.name, id: call.executionId, at: createdAt };
  });
  const contributing = [...fill.combinedFrom, fill.executionId];
  // From the login's first call on. A run resumed after a card records that call again, with the
  // same id and tool: that is the one call. The same id under another tool cannot be told apart.
  const first = recorded.findIndex((call) => call.id === contributing[0]);
  if (first < 0) return null;
  // When the login's first call started (the fill itself is stamped after its call).
  const loginStart = new Date(Math.min(recorded[first]!.at.getTime(), fill.filledAt.getTime()));
  const toolOf = new Map<string, string>();
  const calls: typeof recorded = [];
  for (const call of recorded.slice(first)) {
    const seen = toolOf.get(call.id);
    if (seen === undefined) {
      toolOf.set(call.id, call.name);
      calls.push(call);
    } else if (seen !== call.name) return null;
  }
  const indexes = contributing.map((id) => calls.findIndex((call) => call.id === id));
  const start = indexes[0]!;
  const completing = indexes.at(-1)!;
  // The login's calls in the order they were made, then the card's own request_secret last.
  if (indexes.some((index, at) => index < 0 || (at > 0 && index <= indexes[at - 1]!))) return null;
  if (completing >= calls.length - 1 || calls.at(-1)!.name !== "request_secret") return null;
  const range = calls.slice(start, -1);
  if (range.some((call) => !BETWEEN.has(call.name))) return null;
  const acts = await db.runBrowserAct.findMany({
    where: {
      runId: fill.runId,
      executionId: { in: range.filter((call) => call.name === "browser_act").map((c) => c.id) },
    },
    select: { executionId: true, kinds: true, computerId: true },
  });
  // Every call on the computer the login was typed on.
  if (acts.some((act) => act.computerId !== fill.computerId)) return null;
  const kindsOf = new Map(acts.map((act) => [act.executionId, act.kinds]));
  // How many fields of this saved login each of the login's calls typed: any other secret typed in
  // those calls is another login, which a code card may not follow.
  const fieldsTyped = new Map(
    (
      await db.runLoginFill.findMany({
        where: {
          runId: fill.runId,
          vaultCredentialId: fill.vaultCredentialId,
          executionId: { in: contributing },
        },
        select: { executionId: true, fields: true },
      })
    ).map((row) => [row.executionId, row.fields.length]),
  );
  // Steps between the login's fields and pages, and steps after the login until the card.
  const between: string[] = [];
  const after: string[] = [];
  for (const [offset, call] of range.entries()) {
    const index = start + offset;
    if (call.name !== "browser_act") continue;
    const kinds = kindsOf.get(call.id);
    if (!kinds) return null;
    if (!contributing.includes(call.id)) {
      (index < completing ? between : after).push(...kinds);
      continue;
    }
    // A call that typed part of the login: what it did before, between and after its fields.
    if (kinds.filter((kind) => kind === "fill_secret").length !== fieldsTyped.get(call.id)) {
      return null;
    }
    const first = kinds.indexOf("fill_secret");
    const last = kinds.lastIndexOf("fill_secret");
    if (index !== start) between.push(...kinds.slice(0, Math.max(first, 0)));
    between.push(...kinds.slice(first + 1, last).filter((kind) => kind !== "fill_secret"));
    (index === completing ? after : between).push(...kinds.slice(last + 1));
  }
  const presses = (steps: string[], max: number) =>
    steps.every((kind) => PRESSES.has(kind)) && steps.length <= max;
  return presses(between, MAX_PRESSES_BETWEEN_PAGES) && presses(after, MAX_PRESSES_AFTER_LOGIN)
    ? { loginStart }
    : null;
}

/**
 * Whether another run may have used, or may still use, the computer the login was typed on before
 * the code is typed: a second thread of the same bot, an earlier run in the same thread, or another
 * bot on a shared team computer. Another such run that is working now (BUSY_RUN_STATUSES),
 * or that called a tool or acted on the page since the login's first call started, counts; one only
 * waiting on the person's answer to a card does not. One that did so just before (OTHER_RUN_SLACK_MS) counts too, unless it
 * had already finished by then (Run.completedAt, which every path that ends a run sets). A fill with
 * no recorded computer, or a bot that has since moved to another computer, cannot be judged. A
 * private chat's run works on its member's own computer for that bot, which only the bot's runs use.
 */
async function otherRunOnComputer(
  db: Db,
  fill: { runId: string; botId: string; userId: string; computerId: string | null },
  from: Date,
  to: Date,
): Promise<boolean | "unknown"> {
  const { computerId } = fill;
  if (!computerId) return "unknown";
  const [bot, computer] = await Promise.all([
    db.bot.findUnique({ where: { id: fill.botId }, select: { computerId: true } }),
    db.computer.findUnique({ where: { id: computerId }, select: { scopeKey: true } }),
  ]);
  const memberOwn = computer?.scopeKey === memberComputerScopeKey(fill.botId, fill.userId);
  if (!memberOwn && bot?.computerId !== computerId) return "unknown";
  // While the card's run still holds its bot's lease on the computer (a code card keeps it, see
  // holdComputerForCodeCard), and took it before the login started, none of the bot's other runs
  // can have used the computer since the login, whatever their state, and a call they recorded was
  // still waiting for the computer. Every take of the lease sets Run.computerUseStartedAt, so a run
  // that gave the computer up and took it back after the login is not trusted to have held it.
  // Their acts on the page still count below. Other bots on a team computer hold leases of their own.
  const [lease, run] = await Promise.all([
    db.computerExecutionLease.findFirst({
      where: {
        computerId,
        botId: fill.botId,
        runId: fill.runId,
        expiresAt: { gt: to },
      },
      select: { id: true },
    }),
    db.run.findUnique({ where: { id: fill.runId }, select: { computerUseStartedAt: true } }),
  ]);
  const held = Boolean(lease && run?.computerUseStartedAt && run.computerUseStartedAt <= from);
  const sharing = memberOwn
    ? held
      ? []
      : [fill.botId]
    : (
        await db.bot.findMany({
          where: { computerId, ...(held ? { id: { not: fill.botId } } : {}) },
          select: { id: true },
        })
      ).map((entry) => entry.id);
  const active = await db.run.findFirst({
    where: {
      botId: { in: sharing },
      id: { not: fill.runId },
      // Only runs that can act now, not one paused on a card (see the list).
      status: { in: [...BUSY_RUN_STATUSES] },
    },
    select: { id: true },
  });
  if (active) return true;
  const used = async (gte: Date, lt: Date | undefined, lte: Date | undefined) => {
    const [calls, acts, leases] = await Promise.all([
      db.event.findMany({
        where: {
          botId: { in: sharing },
          type: "agent.tool.called",
          runId: { not: fill.runId },
          createdAt: { gte, lt, lte },
        },
        select: { runId: true },
        distinct: ["runId"],
        take: 50,
      }),
      // A browser act recorded on this computer by any other run, whichever bot it was then.
      db.runBrowserAct.findMany({
        where: {
          computerId,
          runId: { not: fill.runId },
          at: { gte, lt, lte },
        },
        select: { runId: true },
        distinct: ["runId"],
        take: 50,
      }),
      // A bot that took a team computer and has since moved off it: its expired lease stays as a
      // tombstone, changed when it last took or gave up the computer.
      db.computerExecutionLease.findMany({
        where: {
          computerId,
          botId: { notIn: sharing },
          runId: { not: fill.runId },
          updatedAt: { gte, lt, lte },
        },
        select: { runId: true },
        take: 50,
      }),
    ]);
    return [...new Set([...calls, ...acts, ...leases].map((entry) => entry.runId))];
  };
  // Since the login's first call, any other run's call or act counts, whatever its state.
  if ((await used(from, undefined, to)).length) return true;
  // Just before it, only a run that had not yet finished when the login started.
  const before = await used(new Date(from.getTime() - OTHER_RUN_SLACK_MS), from, undefined);
  if (!before.length) return false;
  // Too many to check one by one, or a call no run owns: fail closed.
  if (before.length >= 50 || before.some((id) => id === null)) return true;
  const runs = await db.run.findMany({
    where: { id: { in: before.filter((id) => id !== null) } },
    select: { status: true, completedAt: true },
  });
  // A run that is gone, or was not finished by then, may have been on the page: fail closed.
  if (runs.length < before.length) return true;
  return runs.some(
    (run) =>
      !TERMINAL_RUN_STATUSES.includes(run.status) ||
      !run.completedAt ||
      run.completedAt.getTime() >= from.getTime(),
  );
}
