import { BOT_INSTRUCTIONS_MAX_LENGTH } from "@rakazo/contracts";
import { approvalCardExpires, redactSecrets } from "@rakazo/core";
import {
  argumentGiven,
  BOT_SETTING_ARGS,
  effectiveOwnBotUpdateArgs,
} from "../../bots/update-bot-patch.js";
import { isMuteOnlyToolChange } from "../../tools/fleet-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import { neverAsks, OWN_INSTRUCTIONS_BASELINE_UNKNOWN_ERROR } from "../assembly/run-context.js";
import { isSubagentToolExecution } from "../lifecycle/run-effects.js";
import { refusal } from "../turn/tool-refusal.js";
import type { PrepareRefusal, ToolRequest } from "./run-tool-request.js";
import { currentModelNames } from "./run-tools-fleet.js";

/**
 * Settings that change what this bot runs on, how it speaks or how it works; only the owner's chat
 * sets them, and Auto Review checks them after outside content.
 */
const OWNER_SETTINGS = ["model", "thinkingLevel", "voice", "readAloud", ...BOT_SETTING_ARGS];

/**
 * Everything a bot may change on itself. Credentials, access, approvals and turning tools back
 * on stay in Settings.
 */
const OWN_FIELDS = new Set([
  ...OWNER_SETTINGS,
  "name",
  "description",
  "instructions",
  "instructions_offset",
  "instructionsOffset",
  "color",
  "artifact_id",
  "use_attached_image",
  "notifyOnFinish",
  "dailyCheckIns",
  "notify_on_finish",
  "bot_id",
]);

/**
 * `update_bot` on this bot itself. Under Never ask instructions are written at once; otherwise
 * they go through approval like any other action, and runs someone else started cannot change
 * them, except a run nobody is watching, whose owner answers its card.
 */
export async function prepareOwnBotUpdate(
  ctx: RunContext,
  request: ToolRequest,
): Promise<PrepareRefusal | undefined> {
  const { run } = ctx;
  const { executionId, nextApprovedTool } = request;
  if (nextApprovedTool === "update_bot") {
    // The approved replay runs the stored request.
    request.heldForApproval = typeof request.args.previousInstructions === "string";
    return undefined;
  }
  const { previousInstructions: _previous, reason: _reason, ...given } = request.args;
  const current = await ctx.deps.prisma.bot.findUnique({
    where: { id: run.botId },
    select: {
      name: true,
      description: true,
      instructions: true,
      color: true,
      notifyOnFinish: true,
      dailyCheckIns: true,
      modelProvider: true,
      modelId: true,
      thinkingLevel: true,
      autoSpeak: true,
      voiceId: true,
      replyMode: true,
      teamChatAmbientEnabled: true,
      teamChatRules: true,
      memoryScope: true,
      disabledBuiltinTools: true,
    },
  });
  const modelNames =
    current && argumentGiven(given.model) ? await currentModelNames(ctx, current) : [];
  // A mute sent again as is still reaches the handler, which lets a member mute a bot they do not
  // manage; dropped, the call would read as a settings read they may not make.
  const args = isMuteOnlyToolChange(given)
    ? given
    : await effectiveOwnBotUpdateArgs(ctx.deps.prisma, run, given, current, modelNames);
  request.args = args;
  // A paged read never writes: the handler answers with the settings and names every other field
  // it left out, so the write checks below do not apply to those fields.
  if (argumentGiven(args.instructions_offset ?? args.instructionsOffset)) return undefined;
  const settingsOnly = Object.keys(args).filter(
    (key) => !OWN_FIELDS.has(key) && argumentGiven(args[key]),
  );
  if (settingsOnly.length)
    return refusal(
      "owner_only_settings",
      `Only the owner can change ${settingsOnly.join(", ")}, in Settings.`,
    );
  if (
    typeof args.teamChatRules === "string" &&
    redactSecrets(args.teamChatRules, ctx.secrets) !== args.teamChatRules
  )
    return refusal(
      "team_chat_rules_contain_credentials",
      "teamChatRules cannot contain credentials.",
    );
  // Shared memory widens what this bot reads, so only the owner grants it.
  if (args.memoryScope === "shared")
    return refusal("owner_only_settings", "Only the owner can share your memory, in Settings.");
  const unguarded = await neverAsks(ctx);
  // A run nobody is watching asks its owner on a card that expires unanswered.
  const unattended = !ctx.source.ownerStartedRun && approvalCardExpires(run.trigger);
  if (OWNER_SETTINGS.some((key) => argumentGiven(args[key]))) {
    if (
      isSubagentToolExecution(executionId) ||
      (!unguarded && !ctx.source.ownerStartedRun && !unattended)
    )
      return refusal(
        "owner_only_model_settings",
        "Only the owner can change your settings, from their own chat.",
      );
    request.settingsChange = true;
    if (unattended) {
      request.heldForApproval = true;
      request.ignoresAllowRules = true;
    }
  }
  if (!argumentGiven(args.instructions)) return undefined;
  if (isSubagentToolExecution(executionId))
    return refusal("helper_instructions", "Helpers cannot set instructions.");
  const instructions = String(args.instructions).trim();
  if (instructions.length > BOT_INSTRUCTIONS_MAX_LENGTH)
    return refusal(
      "instructions_too_long",
      `instructions must be at most ${BOT_INSTRUCTIONS_MAX_LENGTH} characters.`,
    );
  if (redactSecrets(instructions, ctx.secrets) !== instructions)
    return refusal("instructions_contain_credentials", "Instructions cannot contain credentials.");
  request.args = { ...args, instructions };
  if (unguarded) return undefined;
  // A run someone else started acts with their authority, and its card is theirs to answer. A new
  // bot's first run sets the instructions its creator asked for, and the owner answers the card of
  // a run nobody is watching.
  if (run.trigger !== "created" && !ctx.source.ownerStartedRun && !unattended)
    return refusal(
      "instructions_run_not_owner_started",
      "Instruction changes are blocked for runs someone else started.",
    );
  if (Object.keys(args).some((key) => key !== "instructions"))
    return refusal(
      "instructions_need_own_call",
      "Change your instructions in their own update_bot call.",
    );
  // An older checkpoint predates the baseline; this attempt must not guess.
  if (ctx.state.ownInstructionsBaseline === undefined)
    return refusal("instructions_baseline_unknown", OWN_INSTRUCTIONS_BASELINE_UNKNOWN_ERROR);
  request.args = {
    instructions,
    reason: "Set in chat",
    // The text the model worked from, not a fresh read: a change that landed since the
    // attempt started conflicts at approval instead of being overwritten.
    previousInstructions: ctx.state.ownInstructionsBaseline,
    // Provenance the approved replay checks; requests stored before the baseline lack it.
    previousInstructionsFromBaseline: true,
  };
  request.heldForApproval = true;
  if (unattended) request.ignoresAllowRules = true;
  return undefined;
}
