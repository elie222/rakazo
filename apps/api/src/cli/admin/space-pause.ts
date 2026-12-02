import {
  activeSpaceRunCount,
  cancelPausedSpaceRuns,
  createThreadEvents,
  recordAuditEvent,
  setSpacePaused,
} from "@rakazo/db";
import type { AdminCommand, AdminContext, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

const STOPS_RUNS =
  "Runs in progress were stopped. Inbound chat messages, emails and webhooks are dropped until it resumes.";

export const spacePauseCommand = spaceCommand("pause", pauseSpace);
export const spaceResumeCommand = spaceCommand("resume", resumeSpace);
export const spaceStatusCommand = spaceCommand("status", spaceStatus);

function spaceCommand(
  word: string,
  run: (context: AdminContext, spaceId: string) => Promise<AdminResult>,
): AdminCommand {
  return {
    path: ["space", word],
    usage: "<spaceId>",
    flags: [],
    parse: ([spaceId, ...extra]) =>
      spaceId && !extra.length ? (context) => run(context, spaceId) : null,
  };
}

async function findSpace(context: AdminContext, spaceId: string) {
  const space = await context.prisma.space.findUnique({
    where: { id: spaceId },
    select: { id: true, name: true, pausedAt: true },
  });
  if (!space) throw new AdminCommandError("No Space has that id");
  return space;
}

/**
 * Stops everything in the Space: no member request, run, routine or job for it does work until it
 * resumes. Its active runs are cancelled rather than left to finish, so nothing writes to it once
 * this returns. Running it again sweeps any run that slipped in.
 */
async function pauseSpace(context: AdminContext, spaceId: string): Promise<AdminResult> {
  const space = await findSpace(context, spaceId);
  const changed = await setSpacePaused(context.prisma, space.id, true);
  if (changed) await record("space.paused", space);
  const events = createThreadEvents(context.prisma, context.realtime);
  const stopped = await cancelPausedSpaceRuns(context.prisma, events, space.id);
  await events.publishSpaceChange?.(space.id, "runs");
  const active = await activeSpaceRunCount(context.prisma, space.id);
  const paused = changed ? "Paused" : "Already paused";
  return {
    text: [
      `${paused} ${space.name} (${space.id}). Stopped ${stopped} run${stopped === 1 ? "" : "s"}.`,
      STOPS_RUNS,
      ...(active ? [`${active} runs are still active: run this again.`] : []),
    ].join("\n"),
    json: { spaceId: space.id, paused: true, changed, stoppedRuns: stopped, activeRuns: active },
  };
}

async function resumeSpace(context: AdminContext, spaceId: string): Promise<AdminResult> {
  const space = await findSpace(context, spaceId);
  const changed = await setSpacePaused(context.prisma, space.id, false);
  if (changed) await record("space.resumed", space);
  await createThreadEvents(context.prisma, context.realtime).publishSpaceChange?.(space.id, "runs");
  return {
    text: `${changed ? "Resumed" : "Not paused:"} ${space.name} (${space.id}).`,
    json: { spaceId: space.id, paused: false, changed },
  };
}

async function spaceStatus(context: AdminContext, spaceId: string): Promise<AdminResult> {
  const space = await findSpace(context, spaceId);
  const active = await activeSpaceRunCount(context.prisma, space.id);
  const state = space.pausedAt ? `paused since ${space.pausedAt.toISOString()}` : "not paused";
  return {
    text: [
      `${space.name} (${space.id}) is ${state}.`,
      active ? `${active} runs are active.` : "No runs are active.",
    ].join("\n"),
    json: {
      spaceId: space.id,
      paused: Boolean(space.pausedAt),
      pausedAt: space.pausedAt?.toISOString() ?? null,
      activeRuns: active,
    },
  };
}

function record(action: string, space: { id: string; name: string }) {
  return recordAuditEvent({
    action,
    actor: { type: "system", label: "operator" },
    spaceId: space.id,
    target: { type: "space", id: space.id, label: space.name },
  });
}
