import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentToolCompletion, SecretStore } from "@rakazo/adapter-kit";
import type { ExternalLoginReference, ProviderCatalogItem } from "@rakazo/contracts";
import {
  ProviderCatalogItem as ProviderCatalogItemSchema,
  parseExternalLoginReference,
} from "@rakazo/contracts";
import { toolResultTaintsRun } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readJsonColumn, recordSecurityEvent, spaceIsShared } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";
import { detectPurchase } from "../payments/purchase-gate.js";
import { routineTaskInstructions } from "../routines/routine-watch.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { isRunTainted } from "../runs/assembly/run-context.js";
import { isSubagentToolExecution } from "../runs/lifecycle/run-effects.js";
import { auditToolCall } from "../runs/tools/run-tool-audit.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import type { ToolRequest } from "../runs/tools/run-tool-request.js";
import type { BotSecretScope } from "../secrets/bot-secrets.js";
import { findBotSecret, findRunLogin, VaultItemRefusedError } from "../secrets/bot-secrets.js";
import { openVaultValue } from "../secrets/vault/vault-values.js";
import { FIND_TOOL } from "../tools/builtin.tool-definition.js";
import { shownToolSearchHit } from "../tools/tool-search/tool-search.js";
import type { ProviderStoreDeps } from "./credential-provider-store.js";
import { connectionKey, loadAttestation, loadConnection } from "./credential-provider-store.js";
import {
  CredentialProviderError,
  callCredentialProvider,
  credentialProviderOriginsFor,
} from "./external-credentials.js";
import {
  HELPER_CANNOT_FILL,
  NO_AUTHENTICATOR_KEY,
  NOT_IN_SHARED_SPACE,
  ONE_LOGIN_PER_CALL,
  OUTSIDE_CONTENT,
  OWNER_STARTED_ONLY,
  PROVIDER_FILL_FAILED,
  SAVED_CONTEXT,
  SIGN_IN_AND_BUY,
  SIGN_IN_AND_PAY_APART,
  STRICT_REQUIRED,
} from "./external-login.prompt.js";
import type {
  ProviderCode,
  ProviderCodeAnswer,
  ProviderFill,
  ProviderFillAnswer,
} from "./external-login-value.js";
import { isExternalLoginValueText } from "./external-login-value.js";

/**
 * When a saved login whose values live with an external credential provider may fill, and the
 * fill itself. Every check runs before the call is gated and again at the fill: the person's own
 * connection, the bot itself rather than a helper, a run the person started, a Space nobody else
 * uses, a strict login bot, and a run (with the history it replays) that has read nothing from
 * outside the site's own pages.
 */

/**
 * Tools that run code, write files where they choose or show the screen on the bot's computer (or
 * the person's).
 * A strict login bot has every one of them turned off in its settings. Every built-in tool is in
 * this list or in NOT_CODE_CAPABLE_TOOLS; a test fails on any new tool that is in neither.
 */
export const CODE_CAPABLE_TOOLS = [
  "shell",
  "write_file",
  "render_plot",
  "computer_act",
  "computer_observe",
  "launch_app",
  "open_path",
  "user_computer_shell",
  "user_computer_observe",
  "user_computer_act",
  "skill_create",
  "skill_update",
  "add_mcp_server",
  "run_subagent",
  "generate_image",
  "generate_video",
] as const;
const CODE_CAPABLE = new Set<string>(CODE_CAPABLE_TOOLS);

/**
 * Built-in tools that neither run code nor show a screen. The only file they write is a page's
 * download, into the Downloads folder, which nothing left to a strict login bot runs or opens.
 */
export const NOT_CODE_CAPABLE_TOOLS: ReadonlySet<string> = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "list_files",
  "read_file",
  "attach_file",
  "request_takeover",
  "ask_user",
  "connect_app",
  "message_user",
  "show_products",
  "request_secret",
  "generate_secret",
  "list_secrets",
  "secret_request",
  "forget_secret",
  "save_page",
  "remember",
  "save_shared_memory",
  "delete_shared_memory",
  "remove_mcp_server",
  "web_search",
  "web_fetch",
  "weather_forecast",
  "places_search",
  "user_computer_list",
  "read_meeting_transcript",
  "list_calendars",
  "list_calendar_events",
  "create_calendar_event",
  "list_reminders",
  "create_reminder",
  "complete_reminder",
  "phone_app_usage",
  "post_to_group",
  "broadcast_team_chat_reply",
  "get_team_chat_message_link",
  "delete_team_chat_message",
  "reflect_memory",
  "service_call",
  "cloud_agent_launch",
  "cloud_agent_status",
  "cloud_agent_reply",
  "cloud_agent_cancel",
  "request_purchase",
  "purchase_status",
  "paid_request",
  "search_history",
  "read_history",
  "read_email",
  "delete_email",
  "claim_email_address",
  "send_email",
  "save_memory",
  "recall_memory",
  "forget_memory",
  "task_catalog",
  "scratchpad_list",
  "scratchpad_add",
  "scratchpad_update",
  "scratchpad_complete",
  "scratchpad_remove",
  "board_tickets",
  "ticket_get",
  "ticket_create",
  "ticket_update",
  "ticket_comment",
  "schedule_create",
  "schedule_events",
  "schedule_list",
  "schedule_update",
  "schedule_cancel",
  "end_call",
  "call_user",
  "skill_read",
  "skill_delete",
  "create_space",
  "spawn_bot",
  "update_bot",
  "list_fleet",
  "create_group",
  "update_group",
  "organize_bot",
  "set_child_instructions",
  "set_child_bot_model",
  "create_child_routine",
  "archive_bot",
  "message_bot",
  "handoff_to_bot",
  "update_preferences",
  "feedback",
  "connect_agent",
  "respond_agent_connection",
  "message_agent",
]);

export function toolsHash(disabledBuiltinTools: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify([...new Set(disabledBuiltinTools.map((name) => name.trim()))].sort()))
    .digest("hex");
}

type AttestationDeps = {
  prisma: Pick<PrismaClient, "bot" | "externalEffect" | "secret" | "$transaction">;
  secretStore: Pick<SecretStore, "put" | "load" | "delete">;
};

/**
 * Whether the bot is a strict login bot now: attested by its owner, still on the same Private
 * sandbox computer whose home was emptied then, every code-capable tool still off in its settings,
 * and none of them used since. Shared with other features that type secrets.
 *
 * The risk is code planted in the home, which persists across starts. A stop, sleep, restart,
 * Reset, Recover or image update keeps or restores only what the home held since it was emptied
 * (every saved copy is newer), and nothing that runs code has run there since, so they keep the
 * attestation. A home saved before it would not, so a revision other than the attested one counts
 * only when it was saved after the attestation. The person's own screen control and Shell tab are
 * not recorded anywhere that lasts, so they are not checked (see docs/external-credentials.md).
 */
/**
 * Computers a strict login bot may use: only kinds whose provider declares that deleting the home
 * leaves nothing behind. Other providers follow once they show it and declare it.
 */
export function strictLoginBotComputer(kind: string): boolean {
  return sandboxKindCapabilities(kind).homeDeletionLeavesNothing === true;
}

export async function strictLoginBotAttested(
  deps: AttestationDeps,
  input: { botId: string; userId: string; spaceId: string },
): Promise<boolean> {
  const attestation = await loadAttestation(deps, input.userId, input.botId);
  if (!attestation) return false;
  const bot = await deps.prisma.bot.findFirst({
    where: { id: input.botId, userId: input.userId, spaceId: input.spaceId, archivedAt: null },
    select: {
      computerId: true,
      disabledBuiltinTools: true,
      computer: {
        select: { id: true, kind: true, scope: true, homeRevision: true, homeRevisionAt: true },
      },
    },
  });
  const computer = bot?.computer;
  if (!bot || !computer) return false;
  const disabled = new Set(bot.disabledBuiltinTools.map((name) => name.trim()));
  if (
    computer.id !== attestation.computerId ||
    computer.scope !== "dedicated" ||
    !strictLoginBotComputer(computer.kind) ||
    (computer.homeRevision !== attestation.homeRevision &&
      !(
        computer.homeRevisionAt &&
        computer.homeRevisionAt > new Date(attestation.emptiedAt ?? attestation.at)
      )) ||
    toolsHash(bot.disabledBuiltinTools) !== attestation.toolsHash ||
    CODE_CAPABLE_TOOLS.some((tool) => !disabled.has(tool))
  )
    return false;
  // Bot runs update the bot row, so its own timestamp can't tell a settings change: the tools hash
  // and this check stand in for it. A call that changes nothing (`computer_observe`, or
  // `run_subagent` itself) leaves no row: a look at the screen leaves nothing behind, and a helper's
  // own calls are rows of this bot's runs.
  const used = await deps.prisma.externalEffect.count({
    where: {
      kind: { in: [...CODE_CAPABLE_TOOLS] },
      createdAt: { gte: new Date(attestation.at) },
      run: { botId: input.botId },
    },
  });
  return used === 0;
}

/**
 * Whether this run's owner started it, as a provider fill requires (see the module comment). A
 * routine run counts only as one of the owner's saved routines, as the personal calendar counts it.
 */
function ownerProvenance(ctx: RunContext): boolean {
  const { run, bot, thread, source } = ctx;
  if (source.messagingChannelRun || thread.groupId || run.userId !== bot.userId) return false;
  return source.ownerStartedRun && (run.trigger !== "routine" || Boolean(run.routineId));
}

/**
 * A value-free record of a provider fill, or of why it was refused before the gate or at the fill. Only a
 * value handed to the page browser is a revealed credential; a refusal is a denied tool call.
 */
function fillEvent(
  ctx: RunContext,
  where: {
    stage: "prepare" | "fill";
    connectionId: string | undefined;
    site: string;
    /** An authenticator code rather than the login's fields. */
    code?: boolean;
  },
  result: string,
) {
  if (result !== "provided")
    return auditToolCall(ctx, "browser_act", "denied", {
      reason: `credential_provider_${result}`,
      stage: where.stage,
      ...(where.code && { code: true }),
      connectionId: where.connectionId ?? null,
      site: where.site,
    });
  return recordSecurityEvent({
    type: "credential.revealed",
    userId: ctx.run.userId,
    spaceId: ctx.run.spaceId,
    metadata: {
      procedure: "browser_act",
      kind: where.code ? "credential_provider_code" : "credential_provider_fill",
      stage: where.stage,
      runId: ctx.run.id,
      botId: ctx.bot.id,
      connectionId: where.connectionId ?? null,
      site: where.site,
      result,
    },
  });
}

/**
 * Calls whose results count only when they came from another site: the page tools a sign-in
 * itself needs, and find_tool (see noteToolLookup).
 */
const SITE_CHECKED_TOOLS = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  FIND_TOOL,
]);

/**
 * Reads of earlier messages: they return the thread's history as replay would, including helpers'
 * results and other people's and bots' messages, and reach past a cleared conversation, so they
 * count as outside content though `toolResultTaintsRun` counts them as the bot's own state.
 */
const HISTORY_TOOLS = new Set(["read_history", "search_history"]);
/** The bot's own saved state, which earlier runs may have written from outside content. */
const SAVED_STATE_TOOLS = new Set(["scratchpad_list", "skill_read", "task_catalog"]);

const ToolCallPayload = z.object({
  name: z.string().optional(),
  executionId: z.string().optional(),
});
type RecordedToolCall = z.infer<typeof ToolCallPayload>;

/** This run's recorded tool calls. A payload of another shape stops the fill rather than guess. */
async function recordedToolCalls(ctx: RunContext): Promise<RecordedToolCall[]> {
  const events = await ctx.deps.prisma.event.findMany({
    where: { runId: ctx.runId, type: "agent.tool.called" },
    select: { id: true, payload: true },
  });
  return events.map(({ id, payload }) =>
    readJsonColumn(
      ToolCallPayload,
      payload ?? {},
      { table: "events", column: "payload", id },
      "reject",
    ),
  );
}

const FoundTools = z.object({ details: z.object({ tools: z.array(z.unknown()) }) });

/**
 * Records a find_tool call that found only built-in tools, exactly as this run offers them, as
 * reading from no site. One that found anything else (a connector's or MCP server's tool, a paid
 * service, an app to connect), or that failed, is not recorded and counts as outside content.
 */
export function noteToolLookup(ctx: RunContext, completion: AgentToolCompletion) {
  if (completion.name !== FIND_TOOL || completion.error !== undefined) return;
  const answer = FoundTools.safeParse(completion.result);
  if (!answer.success) return;
  const found = answer.data.details.tools;
  const builtins = ctx.tools.builtins.map(({ name, description, inputSchema }) =>
    shownToolSearchHit({ id: name, name, description, inputSchema, next: "use_tool" }),
  );
  if (!found.every((hit) => builtins.some((builtin) => isDeepStrictEqual(hit, builtin)))) return;
  ctx.state.resultOrigins ??= new Map();
  ctx.state.resultOrigins.set(completion.executionId, new Set());
}

/**
 * Whether content from outside the login's own sites entered this run: a message someone else
 * sent, what a routine's change trigger read (an MCP event, a changed page), any tool result the
 * replayed thread history carries (which tells no site apart), earlier messages read with the
 * history tools, a page the page tools read on any other site or on one the run never saw (what a
 * failed step shows of the page left open), a result of any other tool that brings in outside
 * text (connector and MCP reads such as chat history, web pages fetched or searched, email, files,
 * the screen, other bots, a find_tool call that found more than built-in tools), or anything a
 * tool's own handler marked as outside content though its name counts as the bot's own state
 * (recalled memory, a reflection, a saved page's source or titles).
 * The call doing the fill is left out: nothing it reads reaches the model before the fill. A call
 * refused before it ran is recorded as reading from no site. A call whose sites are not known (one
 * still running beside this call, or one from a checkpoint that predates them) counts, and so does
 * a run whose calls were not recorded.
 */
export async function outsideContentEnteredRun(
  ctx: RunContext,
  sites: readonly string[],
  executionId: string,
): Promise<boolean> {
  const { prompt } = ctx.task;
  if (ctx.run.trigger === "routine" && routineTaskInstructions(prompt) !== prompt) return true;
  if (ctx.source.replaysOutsideContent) return true;
  const calls = await recordedToolCalls(ctx);
  if (calls.some((call) => call.name && HISTORY_TOOLS.has(call.name))) return true;
  if (ctx.state.markedOutsideContent) return true;
  if (!(await isRunTainted(ctx))) return false;
  if (await ctx.trust.receivedOutsideMessage()) return true;
  if (calls.length === 0) return true;
  return calls.some((call) => {
    if (call.name === undefined) return true;
    if (!toolResultTaintsRun(call.name)) return false;
    if (!SITE_CHECKED_TOOLS.has(call.name)) return true;
    if (call.executionId === executionId) return false;
    const origins =
      call.executionId === undefined ? null : ctx.state.resultOrigins?.get(call.executionId);
    return !origins || [...origins].some((origin) => !sites.includes(origin));
  });
}

/** Whether the bot's saved memory, scratchpad, tasks, skills or a history summary reached the model. */
export async function savedContextEnteredRun(ctx: RunContext): Promise<boolean> {
  if (ctx.source.loadsSavedContext) return true;
  const calls = await recordedToolCalls(ctx);
  return calls.some((call) => call.name && SAVED_STATE_TOOLS.has(call.name));
}

function storeDeps(ctx: RunContext): ProviderStoreDeps {
  return { prisma: ctx.deps.prisma, secretStore: ctx.deps.secretStore };
}

type Refusal = { error: string; result: string };

/** Why this run may not fill this provider login, or undefined when it may. */
async function providerFillRefusal(
  ctx: RunContext,
  reference: ExternalLoginReference,
  at: { executionId: string; sites: readonly string[] },
): Promise<Refusal | undefined> {
  const { run } = ctx;
  const connection = await loadConnection(storeDeps(ctx), run.userId, reference.connection);
  const refuse = (result: string, error = PROVIDER_FILL_FAILED) => ({ error, result });
  if (
    !connection ||
    !connectionKey(connection) ||
    !credentialProviderOriginsFor(run.userId).includes(connection.origin)
  )
    return refuse("not_connected");
  if (isSubagentToolExecution(at.executionId)) return refuse("helper", HELPER_CANNOT_FILL);
  if (!ownerProvenance(ctx)) return refuse("not_owner_started", OWNER_STARTED_ONLY);
  if (await spaceIsShared(ctx.deps.prisma, run.spaceId))
    return refuse("shared_space", NOT_IN_SHARED_SPACE);
  // The run's own offer is fixed when it starts, before any later settings change.
  if (ctx.tools.builtins.some((tool) => CODE_CAPABLE.has(tool.name)))
    return refuse("not_strict", STRICT_REQUIRED);
  const strict = await strictLoginBotAttested(
    { prisma: ctx.deps.prisma, secretStore: ctx.deps.secretStore },
    { botId: ctx.bot.id, userId: run.userId, spaceId: run.spaceId },
  );
  if (!strict) return refuse("not_strict", STRICT_REQUIRED);
  // After the bot's own checks, whose fix is in its settings rather than a cleared conversation.
  if (await savedContextEnteredRun(ctx)) return refuse("saved_context", SAVED_CONTEXT);
  if (await outsideContentEnteredRun(ctx, at.sites, at.executionId))
    return refuse("outside_content", OUTSIDE_CONTENT);
  return undefined;
}

type ReaderDeps = { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> };

/**
 * The login saved under this name when its value is a provider reference (undefined when that
 * reference no longer parses), read as the vault reads it, so a value under a vault key is seen
 * too. A login saved at something that is not a site, or before today's rules, is never one.
 */
async function providerLoginRow(deps: ReaderDeps, scope: BotSecretScope, name: string) {
  const found = await findBotSecret(deps.prisma, scope, name).catch((error: unknown) => {
    if (error instanceof VaultItemRefusedError) return undefined;
    throw error;
  });
  if (!found || "hidden" in found || found.destination.auth.type !== "login") return undefined;
  const row = await deps.prisma.vaultCredential.findUnique({ where: { id: found.id } });
  if (!row) return undefined;
  const plaintext = await openVaultValue(deps.prisma, deps.secretStore, row);
  if (!isExternalLoginValueText(plaintext)) return undefined;
  return { row, reference: parseExternalLoginReference(plaintext) };
}

/**
 * The provider login a vault name holds for this run, read as the fill reads it: a login only this
 * run has comes first and is never a provider login.
 */
async function providerLoginNamed(
  deps: ReaderDeps,
  scope: BotSecretScope,
  runId: string,
  name: string,
) {
  if (await findRunLogin(deps.prisma, deps.secretStore, scope, runId, name)) return undefined;
  return providerLoginRow(deps, scope, name);
}

/**
 * The saved logins a browser_act call fills, trimmed as browser_act reads them, and whether it
 * types each one's authenticator code (fill_code with secret).
 */
function filledLogins(actions: unknown): Map<string, { code: boolean }> {
  const logins = new Map<string, { code: boolean }>();
  for (const raw of Array.isArray(actions) ? actions : []) {
    const step = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const name = typeof step.secret === "string" ? step.secret.trim() : "";
    if (!name || (step.kind !== "fill_secret" && step.kind !== "fill_code")) continue;
    logins.set(name, { code: Boolean(logins.get(name)?.code) || step.kind === "fill_code" });
  }
  return logins;
}

/**
 * Runs right after the saved-card step of a browser_act call: a call that fills a provider login is
 * refused before it is gated when it could not fill. One that may goes on as any other call.
 */
export async function externalLoginUseRefusal(
  ctx: RunContext,
  request: ToolRequest,
  args: Record<string, unknown>,
): Promise<{ error: string } | undefined> {
  // Nothing to check where the deployment names no provider for this person: a provider login
  // there fails closed at the fill.
  if (request.name !== "browser_act" || !credentialProviderOriginsFor(ctx.run.userId).length)
    return undefined;
  const found = [];
  for (const [name, { code }] of filledLogins(args.actions)) {
    const login = await providerLoginNamed(ctx.deps, ctx.run, ctx.run.id, name);
    if (login) found.push({ code, ...login });
  }
  if (found.length === 0) return undefined;
  const [{ code, row, reference }] = found as [(typeof found)[number]];
  const refuse = async (result: string, error: string) => {
    await fillEvent(
      ctx,
      { stage: "prepare", connectionId: reference?.connection, site: row.origin, code },
      result,
    );
    return { error };
  };
  if (found.length > 1) return refuse("several_logins", ONE_LOGIN_PER_CALL);
  if (!reference) return refuse("invalid", PROVIDER_FILL_FAILED);
  if (code && !reference.code) return refuse("no_code", NO_AUTHENTICATOR_KEY);
  if (request.cardUse) return refuse("with_card", SIGN_IN_AND_PAY_APART);
  if (
    args.purchaseApproval !== undefined ||
    (await detectPurchase(ctx, request.name, { ...args, purchaseApproval: undefined }))
  )
    return refuse("with_purchase", SIGN_IN_AND_BUY);
  const refusal = await providerFillRefusal(ctx, reference, {
    executionId: request.executionId,
    sites: [row.origin, ...(row.alsoOn ?? [])],
  });
  return refusal && refuse(refusal.result, refusal.error);
}

// One provider request per login and site in a browser_act call: its steps there share the answer.
const perCall = new WeakMap<ToolCall, Map<string, Promise<ProviderFillAnswer>>>();

/**
 * The provider fill for one tool call, which the page tool hands to the saved-login fill. Every
 * check of `externalLoginUseRefusal` runs again.
 */
export function providerFillFor(ctx: RunContext, call: ToolCall): ProviderFill {
  return ({ name, origin, sites, reference }) => {
    const memo = perCall.get(call) ?? new Map<string, Promise<ProviderFillAnswer>>();
    perCall.set(call, memo);
    const key = `${name}\n${origin}`;
    let pending = memo.get(key);
    if (!pending) {
      pending = loadProviderLogin({ ctx, call, sites }, origin, reference).catch(
        (error: unknown) => {
          getLogger().warn("provider login could not be filled", {
            errorName: error instanceof Error ? error.name : typeof error,
          });
          return { error: PROVIDER_FILL_FAILED };
        },
      );
      memo.set(key, pending);
    }
    return pending;
  };
}

const FillPayload = z.object({
  fields: z
    .array(
      z.object({ label: z.string(), value: z.string().max(4096), hidden: z.boolean() }).strict(),
    )
    .min(1)
    .max(8),
  itemId: z.string(),
  origin: z.string(),
  requestId: z.string(),
});

const CodePayload = z.object({
  code: z.string().regex(/^[0-9]{6,8}$/),
  validUntil: z.number().int().positive(),
  itemId: z.string(),
  origin: z.string(),
  requestId: z.string(),
});

type ProviderAsk<T> = {
  path: "/v1/fill" | "/v1/code";
  kind: "fill" | "code";
  schema: z.ZodType<T>;
  /** Whether the answer is exactly what was asked for; anything else is a mismatch. */
  matches: (answer: T, requestId: string) => boolean;
};

/** One provider request for a login in a tool call, after every check of externalLoginUseRefusal again. */
type FillAt = { ctx: RunContext; call: ToolCall; sites: readonly string[] };

async function askProvider<T>(
  { ctx, call, sites }: FillAt,
  origin: string,
  reference: ExternalLoginReference,
  ask: ProviderAsk<T>,
): Promise<{ answer: T } | { error: string }> {
  const { run, bot } = ctx;
  const code = ask.kind === "code";
  const event = (result: string) =>
    fillEvent(
      ctx,
      { stage: "fill", connectionId: reference.connection, site: origin, code },
      result,
    );
  // A purchase the gate found after the call was prepared never rides on a sign-in.
  if (call.args.purchaseApproval !== undefined) {
    await event("with_purchase");
    return { error: SIGN_IN_AND_BUY };
  }
  const refused = async () => {
    const refusal = await providerFillRefusal(ctx, reference, {
      executionId: call.executionId,
      sites,
    });
    if (refusal) await event(refusal.result);
    return refusal && { error: refusal.error };
  };
  const before = await refused();
  if (before) return before;
  const connection = await loadConnection(storeDeps(ctx), run.userId, reference.connection);
  const key = connection && connectionKey(connection);
  if (!connection || !key) return { error: PROVIDER_FILL_FAILED };
  const requestId = randomBytes(16).toString("base64url");
  let answer: T;
  try {
    const opened = await callCredentialProvider(
      { connectionId: connection.id, userId: run.userId, origin: connection.origin, key },
      {
        method: "POST",
        path: ask.path,
        body: JSON.stringify({
          requestId,
          userId: run.userId,
          botId: bot.id,
          runId: run.id,
          itemId: reference.item,
          origin,
        }),
        payload: { kind: ask.kind, itemId: reference.item, origin },
      },
      { signal: ctx.context.signal },
    );
    answer = ask.schema.parse(JSON.parse(opened ?? ""));
  } catch (error) {
    ctx.context.signal.throwIfAborted();
    await event(error instanceof CredentialProviderError ? error.reason : "invalid");
    return { error: PROVIDER_FILL_FAILED };
  }
  if (!ask.matches(answer, requestId)) {
    await event("mismatch");
    return { error: PROVIDER_FILL_FAILED };
  }
  // A parallel call may have brought outside content in while the provider answered.
  const after = await refused();
  if (after) return after;
  // Handed to the page browser, which types it only into the saved site's page.
  await event("provided");
  return { answer };
}

function loadProviderLogin(
  at: FillAt,
  origin: string,
  reference: ExternalLoginReference,
): Promise<ProviderFillAnswer> {
  // Exactly the item, site and request asked for, with the fields the person saved.
  // Labels exactly as saved: a reference never holds two that differ only in case.
  const expected = reference.fields.map((field) => `${field.label}\n${field.hidden}`).sort();
  return askProvider(at, origin, reference, {
    path: "/v1/fill",
    kind: "fill",
    schema: FillPayload,
    matches: (answer, requestId) =>
      answer.itemId === reference.item &&
      answer.origin === origin &&
      answer.requestId === requestId &&
      isDeepStrictEqual(
        expected,
        answer.fields.map((field) => `${field.label}\n${field.hidden}`).sort(),
      ) &&
      answer.fields.every((field) => field.value.length > 0),
  }).then((got) => ("error" in got ? got : { fields: got.answer.fields }));
}

/**
 * The provider code for one tool call, which the page tool hands to the saved-login code fill.
 * The provider makes the code from the key it keeps; the checks are those of a fill.
 */
export function providerCodeFor(ctx: RunContext, call: ToolCall): ProviderCode {
  return ({ origin, sites, reference }) =>
    askProvider({ ctx, call, sites }, origin, reference, {
      path: "/v1/code",
      kind: "code",
      schema: CodePayload,
      // A code already past its time is not typed; the caller checks again just before typing.
      matches: (answer, requestId) =>
        answer.itemId === reference.item &&
        answer.origin === origin &&
        answer.requestId === requestId &&
        answer.validUntil > Date.now(),
    })
      .then(
        (got): ProviderCodeAnswer =>
          "error" in got ? got : { code: got.answer.code, validUntil: got.answer.validUntil },
      )
      .catch((error: unknown) => {
        getLogger().warn("provider login code could not be loaded", {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return { error: PROVIDER_FILL_FAILED };
      });
}

/** The provider login saved under this name in the scope's vault, with its reference. */
export async function findProviderLogin(deps: ReaderDeps, scope: BotSecretScope, name: string) {
  const login = await providerLoginRow(deps, scope, name);
  return login?.reference ? { row: login.row, reference: login.reference } : undefined;
}

const CatalogAnswer = z.object({ items: z.array(z.unknown()).max(500) });

/**
 * The usable items of a provider's catalog payload; throws when the payload is not a catalog. An
 * item that breaks the rules, such as two field labels that differ only in case, is left out.
 */
export function parseProviderCatalog(plaintext: string | undefined): ProviderCatalogItem[] {
  return CatalogAnswer.parse(JSON.parse(plaintext ?? "")).items.flatMap((item) => {
    const parsed = ProviderCatalogItemSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}
