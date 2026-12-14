import type { RoutineWatch } from "@rakazo/contracts";
import { redactSecrets, textEditsGiven } from "@rakazo/core";
import { isPrivateBot, routineVisibleWhere } from "@rakazo/db";
import type { FleetCardSummary } from "../../approvals/approval-ask.js";
import { approvalDetailLength, MAX_APPROVAL_SUMMARY_LENGTH } from "../../approvals/approval-ask.js";
import { mcpEventToolError } from "../../mcp/events/event-client.js";
import {
  desktopGuardApplies,
  desktopGuardRefusalMessage,
  protectedComputerLifecycleRefusal,
} from "../../providers/computer/desktop/desktop-command-guard.js";
import {
  checkRoutineConnectors,
  formatChatMissingConnectorsRefusal,
} from "../../routines/routine-connectors.js";
import { findRoutinesTarget } from "../../routines/routine-target.js";
import { toolEventsFromArg } from "../../routines/routine-triggers.js";
import { parseRoutineWatch } from "../../routines/routine-watch.js";
import {
  addScratchpadItemFromTool,
  completeScratchpadItemFromTool,
  listScratchpadItemsFromTool,
  removeScratchpadItemFromTool,
  updateScratchpadItemFromTool,
} from "../../tasks/scratchpad-tools.js";
import { taskCatalogFromTool } from "../../tasks/task-catalog.js";
import {
  commentTicket,
  createTicket,
  getTicket,
  listBoardTickets,
  updateTicket,
} from "../../tasks/ticket-tools.js";
import { cardName } from "../../tools/fleet-tools.js";
import type { ScheduleToolDeps } from "../../tools/schedule-tools.js";
import {
  cancelScheduleFromTool,
  commandWatchFromTool,
  compactScheduleInput,
  createScheduleFromTool,
  isScheduleValueProvided,
  listSchedulesFromTool,
  scheduleCreateError,
  scheduleCreateFields,
  scheduleTimingArgs,
  updateScheduleFromTool,
} from "../../tools/schedule-tools.js";
import { routineApprovalChanges, routineApprovalLines } from "../../tools/schedule-update-view.js";
import {
  skillCreateFromTool,
  skillDeleteFromTool,
  skillReadFromTool,
  skillUpdateFromTool,
} from "../../tools/skill-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolHandlers } from "./run-tool-gate.js";

/** A command watch may not run what the desktop guard keeps the bot from running itself. */
function commandWatchGuardError(ctx: RunContext, watch: unknown): string | undefined {
  const command = commandWatchFromTool(watch);
  const refusal = command === undefined ? undefined : protectedComputerLifecycleRefusal(command);
  return desktopGuardApplies(ctx.computer) && refusal ? desktopGuardRefusalMessage() : undefined;
}

function parseToolWatchArg(value: unknown): RoutineWatch | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    try {
      return parseRoutineWatch(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return parseRoutineWatch(value);
}

/** The chat app and GitHub webhook a tool's `on` asks for; undefined when it sets neither. */
function triggersFromToolOn(
  value: unknown,
): { messageProvider: string | null; githubEnabled: boolean } | undefined {
  if (!isScheduleValueProvided(value)) return undefined;
  const parsed = toolEventsFromArg(value);
  if ("error" in parsed) return undefined;
  return {
    messageProvider:
      typeof parsed.on.chat === "string" && parsed.on.chat.trim()
        ? parsed.on.chat.trim().toLowerCase()
        : null,
    githubEnabled: Boolean(parsed.on.git),
  };
}

/** What `schedule_create` asks of the routine's connectors. */
function createConnectorDraft(
  args: Record<string, unknown>,
  fields: { name?: string; prompt?: string },
) {
  return {
    name: fields.name,
    prompt: fields.prompt,
    messageProvider: null,
    ...triggersFromToolOn(args.on),
    watch: parseToolWatchArg(args.watch),
  };
}

/**
 * Pre-save connector check for chat schedule tools: verifies apps, MCP servers, and chat
 * channels named in the routine are connected before saving an active routine.
 */
async function scheduleConnectorRefusal(
  ctx: RunContext,
  botId: string,
  draft: {
    name?: string;
    prompt?: string;
    messageProvider?: string | null;
    watch?: RoutineWatch | null;
    githubEnabled?: boolean;
  },
): Promise<string | undefined> {
  const { deps, run } = ctx;
  const check = await checkRoutineConnectors(
    deps,
    deps.mcpOAuth,
    { spaceId: run.spaceId, userId: run.userId },
    botId,
    draft,
    ctx.context?.signal,
  );
  return formatChatMissingConnectorsRefusal(check, {
    canConnectApp: !ctx.tools?.disabled?.has("connect_app"),
  });
}

async function scheduleUpdateConnectorRefusal(
  ctx: RunContext,
  args: Record<string, unknown>,
  planned: {
    routineId: string;
    name: string;
    active: boolean;
    changes: { prompt?: { after?: unknown } };
  },
): Promise<string | undefined> {
  if (!planned.active) return undefined;
  const target = await routinesTarget(ctx, "schedule_update", args);
  if ("error" in target) return undefined;
  const existing =
    typeof ctx.deps.prisma.routine?.findFirst === "function"
      ? await ctx.deps.prisma.routine.findFirst({
          where: { id: planned.routineId, spaceId: ctx.run.spaceId, botId: target.botId },
          select: {
            userId: true,
            prompt: true,
            messageProvider: true,
            watch: true,
            githubEnabled: true,
          },
        })
      : null;
  // The routine runs with its owner's accounts. Another member may only pause or resume it, and
  // their own connections say nothing about whether it can run, as routines.update also leaves.
  if (existing && existing.userId !== ctx.run.userId) return undefined;
  const prompt =
    typeof planned.changes.prompt?.after === "string"
      ? planned.changes.prompt.after
      : isScheduleValueProvided(args.prompt)
        ? String(args.prompt)
        : existing?.prompt;
  const triggers = triggersFromToolOn(args.on);
  const messageProvider = triggers ? triggers.messageProvider : (existing?.messageProvider ?? null);
  const githubEnabled = triggers ? triggers.githubEnabled : Boolean(existing?.githubEnabled);
  const watch = isScheduleValueProvided(args.watch)
    ? parseToolWatchArg(args.watch)
    : parseRoutineWatch(existing?.watch);
  return scheduleConnectorRefusal(ctx, target.botId, {
    name: planned.name,
    prompt,
    messageProvider,
    watch,
    githubEnabled,
  });
}

/**
 * What `schedule_create` refuses before saving anything. Checked before the approval gate,
 * so a routine that cannot be saved returns its error and shows no card; the handler checks again.
 */
export async function scheduleCreateRefusal(
  ctx: RunContext,
  args: Record<string, unknown>,
): Promise<{ error: string } | undefined> {
  const { deps, run, bot, thread } = ctx;
  const fields = scheduleCreateFields(args);
  const error =
    commandWatchGuardError(ctx, args.watch) ??
    (await scheduleCreateError(deps, {
      spaceId: run.spaceId,
      botId: bot.id,
      userId: run.userId,
      threadId: thread.id,
      memberUserId: ctx.privateMemberUserId,
      ...fields,
    })) ??
    (await scheduleConnectorRefusal(ctx, bot.id, createConnectorDraft(args, fields)));
  return error ? { error } : undefined;
}

/** The routines this run may see on a bot: a private chat's own, never another member's. */
async function routineVisibilityFor(ctx: RunContext, botId: string) {
  const bot =
    botId === ctx.bot.id
      ? ctx.bot
      : await ctx.deps.prisma.bot.findFirst({
          where: { id: botId, spaceId: ctx.run.spaceId },
          select: { conversationMode: true },
        });
  return routineVisibleWhere(ctx.privateMemberUserId, bot ? isPrivateBot(bot) : false);
}

/** The task catalog, scratchpad, ticket board, schedules and skills. */
export const taskTools: ToolHandlers = {
  async task_catalog(ctx) {
    const { deps, run, bot, thread } = ctx;
    return taskCatalogFromTool(deps, {
      spaceId: run.spaceId,
      botId: bot.id,
      userId: run.userId,
      memberUserId: ctx.privateMemberUserId,
      visible: await routineVisibilityFor(ctx, bot.id),
      ...(thread.groupId ? { groupThreadId: thread.id } : {}),
    });
  },
  async scratchpad_list(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    return listScratchpadItemsFromTool(deps, {
      spaceId: run.spaceId,
      botId: bot.id,
      memberUserId: ctx.privateMemberUserId,
      includeDone: Boolean(args.includeDone),
    });
  },
  async scratchpad_add(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    const created = await addScratchpadItemFromTool(deps, {
      spaceId: run.spaceId,
      botId: bot.id,
      memberUserId: ctx.privateMemberUserId,
      userId: run.userId,
      title: String(args.title ?? ""),
      status: args.status ? String(args.status) : undefined,
      notes: args.notes !== undefined ? String(args.notes) : undefined,
    });
    return call.finish(created);
  },
  async scratchpad_update(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    const updated = await updateScratchpadItemFromTool(deps, {
      spaceId: run.spaceId,
      botId: bot.id,
      memberUserId: ctx.privateMemberUserId,
      userId: run.userId,
      itemId: String(args.itemId ?? ""),
      title: args.title !== undefined ? String(args.title) : undefined,
      status: args.status !== undefined ? String(args.status) : undefined,
      notes: args.notes !== undefined ? String(args.notes) : undefined,
    });
    return call.finish(updated);
  },
  async scratchpad_complete(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    const completed = await completeScratchpadItemFromTool(deps, {
      spaceId: run.spaceId,
      botId: bot.id,
      memberUserId: ctx.privateMemberUserId,
      userId: run.userId,
      itemId: String(args.itemId ?? ""),
    });
    return call.finish(completed);
  },
  async scratchpad_remove(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    const removed = await removeScratchpadItemFromTool(deps, {
      spaceId: run.spaceId,
      botId: bot.id,
      memberUserId: ctx.privateMemberUserId,
      userId: run.userId,
      itemId: String(args.itemId ?? ""),
    });
    return call.finish(removed);
  },
  async board_tickets(ctx, call) {
    const { deps, run } = ctx;
    const { args } = call;
    return call.finish(
      await listBoardTickets(deps, {
        spaceId: run.spaceId,
        status: args.status !== undefined ? String(args.status) : undefined,
        archived: args.archived === true,
        assigneeBotId: args.ownerBotId !== undefined ? String(args.ownerBotId) : undefined,
        cursor: args.cursor !== undefined ? String(args.cursor) : undefined,
      }),
    );
  },
  async ticket_get(ctx, call) {
    const { deps, run } = ctx;
    const { args } = call;
    return call.finish(
      await getTicket(deps, {
        spaceId: run.spaceId,
        ref: String(args.ref ?? ""),
      }),
    );
  },
  async ticket_create(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    return call.finish(
      await createTicket(deps, {
        spaceId: run.spaceId,
        botId: bot.id,
        userId: run.userId,
        title: String(args.title ?? ""),
        description: args.description !== undefined ? String(args.description) : undefined,
        priority: args.priority !== undefined ? String(args.priority) : undefined,
        ownerBotId: args.ownerBotId !== undefined ? String(args.ownerBotId) : undefined,
      }),
    );
  },
  async ticket_update(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    return call.finish(
      await updateTicket(deps, {
        spaceId: run.spaceId,
        botId: bot.id,
        userId: run.userId,
        id: String(args.id ?? ""),
        title: args.title !== undefined ? String(args.title) : undefined,
        description: args.description !== undefined ? String(args.description) : undefined,
        priority: args.priority !== undefined ? String(args.priority) : undefined,
        status: args.status !== undefined ? String(args.status) : undefined,
        archived: typeof args.archived === "boolean" ? args.archived : undefined,
        ownerBotId: args.ownerBotId !== undefined ? String(args.ownerBotId) : undefined,
      }),
    );
  },
  async ticket_comment(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    return call.finish(
      await commentTicket(deps, {
        spaceId: run.spaceId,
        botId: bot.id,
        userId: run.userId,
        id: String(args.id ?? ""),
        body: String(args.body ?? ""),
      }),
    );
  },
  async schedule_events(ctx, call) {
    const { deps, run, bot } = ctx;
    if (!deps.mcpEvents) return { sources: [] };
    const scope = { spaceId: run.spaceId, userId: run.userId, botId: bot.id };
    const serverId = typeof call.args.serverId === "string" ? call.args.serverId.trim() : "";
    if (!serverId) return { sources: await deps.mcpEvents.servers(scope) };
    const event = typeof call.args.event === "string" ? call.args.event : "";
    try {
      return event
        ? { inputSchema: await deps.mcpEvents.schema(scope, serverId, event) }
        : { events: await deps.mcpEvents.types(scope, serverId) };
    } catch (error) {
      return { error: mcpEventToolError(error) };
    }
  },
  async schedule_create(ctx, call) {
    const { deps, run, bot, thread } = ctx;
    const { args } = call;
    const fields = scheduleCreateFields(args);
    const refusal =
      commandWatchGuardError(ctx, args.watch) ??
      (await scheduleConnectorRefusal(ctx, bot.id, createConnectorDraft(args, fields)));
    if (refusal) return call.finish({ error: refusal });
    const created = await createScheduleFromTool(deps, {
      spaceId: run.spaceId,
      botId: bot.id,
      userId: run.userId,
      threadId: thread.id,
      memberUserId: ctx.privateMemberUserId,
      ...fields,
    });
    return call.finish(created);
  },
  async schedule_update(ctx, call) {
    const planned = await onScheduleUpdateCall(ctx, call.args, (deps, input) =>
      updateScheduleFromTool(deps, input, { preview: true }),
    );
    if ("error" in planned) return call.finish(planned);
    const connectorError = await scheduleUpdateConnectorRefusal(ctx, call.args, planned);
    if (connectorError) return call.finish({ error: connectorError });
    const saved = await onScheduleUpdateCall(ctx, call.args, (deps, input) =>
      updateScheduleFromTool(deps, input),
    );
    if ("error" in saved) return call.finish(saved);
    const prompt = saved.changes.prompt?.after;
    if (textEditsGiven(call.args.promptEdits) && typeof prompt === "string") {
      return call.finish({
        ...saved,
        changes: { ...saved.changes, prompt: { promptLength: prompt.length } },
      });
    }
    return call.finish(saved);
  },
  async schedule_list(ctx, call) {
    const { deps, run } = ctx;
    const target = await routinesTarget(ctx, call.name, call.args);
    if ("error" in target) return target;
    return listSchedulesFromTool(deps, {
      spaceId: run.spaceId,
      botId: target.botId,
      visible: await routineVisibilityFor(ctx, target.botId),
      ...(target.groupThreadId ? { groupThreadId: target.groupThreadId } : {}),
    });
  },
  async schedule_cancel(ctx, call) {
    const { deps, run } = ctx;
    const { args } = call;
    const target = await routinesTarget(ctx, call.name, args);
    if ("error" in target) return call.finish(target);
    const cancelled = await cancelScheduleFromTool(deps, {
      spaceId: run.spaceId,
      botId: target.botId,
      visible: await routineVisibilityFor(ctx, target.botId),
      ...(target.groupThreadId ? { threadId: target.groupThreadId } : {}),
      routineId: args.routineId ? String(args.routineId) : undefined,
      name: args.name ? String(args.name) : undefined,
    });
    return call.finish(cancelled);
  },
  async skill_read(ctx, call) {
    const { deps, run } = ctx;
    const { args } = call;
    return skillReadFromTool(
      deps.prisma,
      {
        spaceId: run.spaceId,
        userId: run.userId,
      },
      {
        name: args.name ? String(args.name) : undefined,
        skillId: args.skillId ? String(args.skillId) : undefined,
        file: args.file ? String(args.file) : undefined,
      },
    );
  },
  async skill_create(ctx, call) {
    const { deps, run } = ctx;
    const { args } = call;
    return call.finish(
      await skillCreateFromTool(
        deps.prisma,
        {
          spaceId: run.spaceId,
          userId: run.userId,
        },
        {
          name: args.name ? String(args.name) : undefined,
          description: args.description ? String(args.description) : undefined,
          body: args.body ? String(args.body) : undefined,
          content: args.content ? String(args.content) : undefined,
        },
      ),
    );
  },
  async skill_update(ctx, call) {
    const { deps, run } = ctx;
    const { args } = call;
    return call.finish(
      await skillUpdateFromTool(
        deps.prisma,
        {
          spaceId: run.spaceId,
          userId: run.userId,
        },
        {
          name: args.name ? String(args.name) : undefined,
          skillId: args.skillId ? String(args.skillId) : undefined,
          newName: args.newName ? String(args.newName) : undefined,
          description: args.description !== undefined ? String(args.description) : undefined,
          body: args.body !== undefined ? String(args.body) : undefined,
          content: args.content ? String(args.content) : undefined,
        },
        deps.events,
      ),
    );
  },
  async skill_delete(ctx, call) {
    const { deps, run } = ctx;
    const { args } = call;
    return call.finish(
      await skillDeleteFromTool(
        deps.prisma,
        {
          spaceId: run.spaceId,
          userId: run.userId,
        },
        {
          name: args.name ? String(args.name) : undefined,
          skillId: args.skillId ? String(args.skillId) : undefined,
        },
      ),
    );
  },
};

function routinesTarget(ctx: RunContext, name: string, args: Record<string, unknown>) {
  const { deps, fleetRun, bot, thread } = ctx;
  return findRoutinesTarget({ prisma: deps.prisma, fleetRun, botId: bot.id, thread }, name, args);
}

/** A schedule_update call's fields, as its save and its preview both take them. */
function scheduleUpdateInput(args: Record<string, unknown>) {
  const expected = args.expected as { name?: unknown; prompt?: unknown } | undefined;
  const expectedName = typeof expected?.name === "string" ? expected.name : undefined;
  const expectedPrompt = typeof expected?.prompt === "string" ? expected.prompt : undefined;
  return {
    routineId: String(args.routineId ?? ""),
    name: isScheduleValueProvided(args.name) ? String(args.name) : undefined,
    prompt: isScheduleValueProvided(args.prompt) ? String(args.prompt) : undefined,
    promptEdits: textEditsGiven(args.promptEdits) ? args.promptEdits : undefined,
    inChat: typeof args.inChat === "boolean" ? args.inChat : undefined,
    active: typeof args.active === "boolean" ? args.active : undefined,
    timezone: isScheduleValueProvided(args.timezone) ? String(args.timezone) : undefined,
    schedule: compactScheduleInput(scheduleTimingArgs(args)),
    everyMinutes: isScheduleValueProvided(args.everyMinutes) ? args.everyMinutes : undefined,
    watch: isScheduleValueProvided(args.watch) ? args.watch : undefined,
    on: isScheduleValueProvided(args.on) ? args.on : undefined,
    endAt: isScheduleValueProvided(args.endAt) ? String(args.endAt) : undefined,
    // The pinned before-values an approval was shown against, for the fields it writes.
    ...(expectedName !== undefined || expectedPrompt !== undefined
      ? {
          expected: {
            ...(expectedName !== undefined ? { name: expectedName } : {}),
            ...(expectedPrompt !== undefined ? { prompt: expectedPrompt } : {}),
          },
        }
      : {}),
  };
}

/**
 * Runs `apply` on a schedule_update call's target and fields, or answers why the call has no
 * target. The save and the card shown before it both go through here, so they read one call.
 */
async function onScheduleUpdateCall<T>(
  ctx: RunContext,
  args: Record<string, unknown>,
  apply: (
    deps: ScheduleToolDeps,
    input: Parameters<typeof updateScheduleFromTool>[1],
  ) => Promise<T>,
): Promise<T | { error: string }> {
  const { deps, run } = ctx;
  const target = await routinesTarget(ctx, "schedule_update", args);
  if ("error" in target) return target;
  return apply(deps, {
    spaceId: run.spaceId,
    botId: target.botId,
    visible: await routineVisibilityFor(ctx, target.botId),
    userId: run.userId,
    threadId: target.threadId,
    ...(target.groupThreadId ? { scopeThreadId: target.groupThreadId } : {}),
    ...scheduleUpdateInput(args),
  });
}

/** Arguments the comparison cannot represent faithfully keep the generic approval card. */
const PLAIN_CARD_FIELDS = ["delayMinutes", "delaySeconds", "on", "everyMinutes", "endAt", "watch"];

/** The stored name and prompt an approval of a routine edit pins, each for a field the call writes. */
type RoutineBaseline = { name?: string; prompt?: string };

/**
 * The changes a card can show as they will be saved. The save takes the next run from its own
 * clock, as a resumed routine's and a repeating schedule's first occurrence are, unless the call
 * fixes it: an absolute time, a first start, or a pause that clears it.
 */
function cardChanges(
  changes: Record<string, { before: unknown; after: unknown }>,
  args: Record<string, unknown>,
) {
  const { nextRun, ...shown } = changes;
  // A pause is already shown as a status change.
  if (changes.active?.after === false && nextRun?.after === null) return shown;
  const fixed =
    nextRun?.after == null ||
    isScheduleValueProvided(args.runAt) ||
    isScheduleValueProvided(args.startAt);
  return fixed ? changes : shown;
}

/**
 * A schedule_update before the approval gate, answered by the save's own checks: the error that
 * ends the call with no card, or the baseline the approved call replays with and the card to show
 * beside the call's own arguments. The baseline is the routine's name and prompt as the preview
 * read them, for the fields the call writes, whatever the card: an edit that rewrites one is
 * answered, not saved over a newer one. The card shows a change as the save will make it. A
 * call it cannot show whole keeps the plain card: a delay is counted from the clock when the
 * approved call runs, events and a watch's interval are each one whole argument, and a change too
 * long for the card once redacted would lose its tail.
 */
export async function scheduleUpdatePreview(
  ctx: RunContext,
  args: Record<string, unknown>,
): Promise<{ error: string } | { summary?: FleetCardSummary; pinned?: RoutineBaseline }> {
  const planned = await onScheduleUpdateCall(ctx, args, (deps, input) =>
    updateScheduleFromTool(deps, input, { preview: true }),
  );
  if ("error" in planned) return planned;
  const connectorError = await scheduleUpdateConnectorRefusal(ctx, args, planned);
  if (connectorError) return { error: connectorError };
  // The routine as the preview read it. A field the call rewrites is in `changes` with its stored
  // value; one it writes unchanged is not, and then holds what the call sent.
  const { changes } = planned;
  const storedName = typeof changes.name?.before === "string" ? changes.name.before : planned.name;
  const pinned: RoutineBaseline = {
    ...(isScheduleValueProvided(args.name) ? { name: storedName } : {}),
    ...(typeof changes.prompt?.before === "string"
      ? { prompt: changes.prompt.before }
      : isScheduleValueProvided(args.prompt)
        ? { prompt: String(args.prompt).trim() }
        : {}),
  };
  const plain = Object.keys(pinned).length ? { pinned } : {};
  if (PLAIN_CARD_FIELDS.some((field) => isScheduleValueProvided(args[field]))) return plain;
  const { secrets } = ctx;
  const review = routineApprovalChanges(cardChanges(changes, args), secrets);
  if (review.length === 0) return plain;
  const lines = routineApprovalLines(review);
  // With room for a review reason of the longest allowed length leading the detail.
  const room = approvalDetailLength("schedule_update") - MAX_APPROVAL_SUMMARY_LENGTH - 2;
  if (lines.join("\n").length > room) return plain;
  return {
    ...plain,
    summary: {
      title: `Update “${cardName(redactSecrets(storedName, secrets))}”?`,
      lines,
      routineUpdate: { changes: review },
    },
  };
}
