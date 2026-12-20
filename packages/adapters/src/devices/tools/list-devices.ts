import type { RunRecords } from "../../runs/assembly/run-assembly-records.js";
import type { RunContext } from "../../runs/assembly/run-context.js";
import { isSubagentToolExecution } from "../../runs/lifecycle/run-effects.js";
import type { ToolCall } from "../../runs/tools/run-tool-gate.js";
import {
  canReadPairedDeviceDirectory,
  readPairedDeviceDirectory,
} from "../registry/paired-device-directory.js";
import {
  DIRECTORY_ARGS_ERROR,
  DIRECTORY_UNAVAILABLE,
  LIST_DEVICES,
  listDevicesArgs,
} from "./list-devices.tool-definition.js";
import { chosenPhones, rememberPhoneReferences } from "./phone-choice.js";

/** A direct request to the owner's bot, in their own member chat or a single-member Space. */
export function offersDeviceDirectory(
  run: RunContext["run"],
  { origin, bot, thread }: RunRecords,
  source: { authorUserId: string | null } | null,
) {
  if (
    origin ||
    run.delegatedFromRunId ||
    run.routineId ||
    thread.groupId ||
    thread.helperBotId ||
    run.userId !== bot.userId ||
    source?.authorUserId !== run.userId
  )
    return false;
  if (thread.memberUserId)
    return thread.memberUserId === run.userId && thread.memberBotId === bot.id;
  const members = thread.space?.memberships;
  return thread.botId === bot.id && members?.length === 1 && members[0]?.userId === run.userId;
}

async function directoryEnabled(ctx: RunContext) {
  return (
    ctx.tools.builtins.some((tool) => tool.name === LIST_DEVICES) &&
    !(await ctx.trust.receivedOutsideMessage())
  );
}

export async function canReplayDeviceDirectory(ctx: RunContext) {
  return (
    (await directoryEnabled(ctx)) &&
    canReadPairedDeviceDirectory(ctx.deps.prisma, ctx.run, {
      owner: ctx.workerId,
      fence: ctx.fence,
    })
  );
}

export async function currentDirectory(ctx: RunContext) {
  if (!(await directoryEnabled(ctx))) return null;
  const directory = await readPairedDeviceDirectory(ctx.deps.prisma, ctx.run, {
    owner: ctx.workerId,
    fence: ctx.fence,
  });
  ctx.context.signal.throwIfAborted();
  return directory;
}

export async function listDevices(ctx: RunContext, call: ToolCall) {
  const unavailable = { error: DIRECTORY_UNAVAILABLE };
  if (isSubagentToolExecution(call.executionId)) return call.finish(unavailable);
  if (!listDevicesArgs.safeParse(call.args).success)
    return call.finish({ error: DIRECTORY_ARGS_ERROR });
  const directory = await currentDirectory(ctx);
  if (!directory) return call.finish(unavailable);
  // An explicit approval needs a completion receipt, never a cached directory.
  if (!(await call.persistEffectResult({ ok: true }))) return unavailable;
  rememberPhoneReferences(ctx, directory);
  const choice = ctx.state.phoneChoice;
  if (!choice?.choiceId) return directory;
  return {
    ...directory,
    phoneChoice: { choiceId: choice.choiceId, ...chosenPhones(ctx.runId, directory, choice) },
  };
}
