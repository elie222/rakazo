import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { ExternalLoginReference, ProviderCatalogItem } from "@rakazo/contracts";
import {
  ProviderCatalogItem as ProviderCatalogItemSchema,
  parseExternalLoginReference,
} from "@rakazo/contracts";
import { toolResultTaintsRun } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { recordSecurityEvent, spaceIsShared } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { detectPurchase } from "../payments/purchase-gate.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { isRunTainted } from "../runs/assembly/run-context.js";
import { isSubagentToolExecution } from "../runs/lifecycle/run-effects.js";
import { auditToolCall } from "../runs/tools/run-tool-audit.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import type { ToolRequest } from "../runs/tools/run-tool-request.js";
import type { BotSecretScope } from "../secrets/bot-secrets.js";
import { findBotSecret, findRunLogin } from "../secrets/bot-secrets.js";
import type { ProviderStoreDeps } from "./credential-provider-store.js";
import { connectionKey, loadAttestation, loadConnection } from "./credential-provider-store.js";
import {
  CredentialProviderError,
  callCredentialProvider,
  credentialProviderOriginsFor,
} from "./external-credentials.js";
import type {
  ProviderCode,
  ProviderCodeAnswer,
  ProviderFill,
  ProviderFillAnswer,
} from "./external-login-value.js";
import {
  isExternalLoginValueText,
  NO_AUTHENTICATOR_KEY,
  PROVIDER_FILL_FAILED,
} from "./external-login-value.js";

/**
 * When a saved login whose values live with an external credential provider may fill, and the
 * fill itself. Every check runs when the approval card is prepared and again at the fill:
 * the person's own connection, a run the person started,
 * a Space nobody else uses, a strict login bot when the connection asks for one, and a card
 * the person approved for this very call unless the login fills without asking.
 */

/**
 * Tools that run code, write files or show the screen on the bot's computer (or the person's).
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

/** Built-in tools that neither run code nor write files on a computer, nor show a screen. */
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
  "post_to_group",
  "reflect_memory",
  "service_search",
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

const SIGN_IN_AND_BUY =
  "This call signs in and would also complete a purchase, so nothing was done. Sign in first; buy in a separate browser_act call.";
const NOT_APPROVED =
  "The user has not approved this sign-in, so nothing was typed. Call browser_act again; that asks the user.";
const STRICT_REQUIRED =
  "This login fills only on a strict login bot, and this bot is not one now (its tools, computer or settings changed since it was made one, or it never was). Ask the user to sign in with request_takeover, or to make this bot a login bot again in its settings.";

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
 * Computers a strict login bot may use: only those this server runs itself, where deleting the
 * home is proven to leave nothing behind. Other providers follow once that is shown for them.
 */
export function strictLoginBotComputer(kind: string): boolean {
  return kind === "docker";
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
  // and this check stand in for it.
  const used = await deps.prisma.externalEffect.count({
    where: {
      kind: { in: [...CODE_CAPABLE_TOOLS] },
      createdAt: { gte: new Date(attestation.at) },
      run: { botId: input.botId },
    },
  });
  return used === 0;
}

/** Whether this run's owner started it, as a provider fill requires (see the module comment). */
function ownerProvenance(ctx: RunContext): boolean {
  const { run, bot, thread, source } = ctx;
  if (source.messagingChannelRun || thread.groupId || run.userId !== bot.userId) return false;
  return source.ownerStartedRun;
}

/**
 * A value-free record of a provider fill, or of why it was refused at the card or the fill. Only a
 * value handed to the page browser is a revealed credential; a refusal is a denied tool call.
 */
function fillEvent(
  ctx: RunContext,
  where: {
    stage: "card" | "fill";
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

function storeDeps(ctx: RunContext): ProviderStoreDeps {
  return { prisma: ctx.deps.prisma, secretStore: ctx.deps.secretStore };
}

type Refusal = { error: string; result: string };

/** Why this run may not fill this provider login, or undefined when it may. */
async function providerFillRefusal(
  ctx: RunContext,
  reference: ExternalLoginReference,
  executionId: string,
): Promise<{ refusal?: Refusal; strict: boolean; label: string }> {
  const { run } = ctx;
  const connection = await loadConnection(storeDeps(ctx), run.userId, reference.connection);
  const label = connection?.label ?? "";
  const refuse = (result: string, error = PROVIDER_FILL_FAILED) => ({
    refusal: { error, result },
    strict: false,
    label,
  });
  if (
    !connection ||
    !connectionKey(connection) ||
    !credentialProviderOriginsFor(run.userId).includes(connection.origin)
  )
    return refuse("not_connected");
  if (isSubagentToolExecution(executionId))
    return refuse("helper", "Helpers cannot fill provider logins. Fill it yourself.");
  if (!ownerProvenance(ctx))
    return refuse(
      "not_owner_started",
      "Provider logins fill only in runs the user started themselves. Ask the user to sign in with request_takeover.",
    );
  if (await spaceIsShared(ctx.deps.prisma, run.spaceId))
    return refuse(
      "shared_space",
      "Provider logins don't fill in a Space shared with other people. Ask the user to sign in with request_takeover.",
    );
  const strict = await strictLoginBotAttested(
    { prisma: ctx.deps.prisma, secretStore: ctx.deps.secretStore },
    { botId: ctx.bot.id, userId: run.userId, spaceId: run.spaceId },
  );
  // The run's own offer is fixed when it starts, before any later settings change.
  const runOffersCode = ctx.tools.builtins.some((tool) => CODE_CAPABLE.has(tool.name));
  const strictNow = strict && !runOffersCode;
  if (connection.strict && !strictNow) return refuse("not_strict", STRICT_REQUIRED);
  return { strict: strictNow, label };
}

/** A provider login a person approved for one browser_act call, carried in its stored request. */
export type ExternalLoginApproval = {
  name: string;
  site: string;
  connection: string;
  item: string;
  title: string;
  savedAt: string;
  /** The call also types the login's authenticator code; no approval without it covers one. */
  code?: true;
};

const ApprovalSchema = z
  .object({
    name: z.string(),
    site: z.string(),
    connection: z.string(),
    item: z.string(),
    title: z.string(),
    savedAt: z.string(),
    code: z.literal(true).optional(),
  })
  .strict();

type VaultRow = {
  id: string;
  ciphertext: string;
  origin: string;
  title: string;
  updatedAt: Date;
};

/**
 * The provider login a vault name holds for this run, read as the fill reads it: a login only this
 * run has comes first and is never a provider login.
 */
async function providerLoginNamed(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> },
  scope: BotSecretScope,
  runId: string,
  name: string,
): Promise<{ row: VaultRow; reference: ExternalLoginReference | undefined } | undefined> {
  if (await findRunLogin(deps.prisma, deps.secretStore, scope, runId, name)) return undefined;
  // A login saved at something that is not a site is never a provider login.
  const found = await findBotSecret(deps.prisma, scope, name).catch(() => undefined);
  if (!found || "hidden" in found || found.destination.auth.type !== "login") return undefined;
  const row = await deps.prisma.vaultCredential.findUnique({
    where: { id: found.id },
    select: { id: true, ciphertext: true, origin: true, title: true, updatedAt: true },
  });
  if (!row) return undefined;
  const plaintext = await deps.secretStore.load(row.ciphertext, row.id);
  if (!isExternalLoginValueText(plaintext)) return undefined;
  return { row, reference: parseExternalLoginReference(plaintext) };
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

/** Whether the call types this login's authenticator code, which its approval must name. */
function asksCode(actions: unknown, name: string): boolean {
  return Boolean(filledLogins(actions).get(name)?.code);
}

/** The page tools a sign-in itself needs; what they read is the site being signed in to. */
const SIGN_IN_PAGE_TOOLS = new Set(["browser_navigate", "browser_snapshot", "browser_act"]);

/**
 * Whether content from outside the page tools entered this run: a message someone else sent, or a
 * result of any tool that brings in outside text (connector and MCP reads such as chat history,
 * web pages fetched or searched, email, files, the screen, other bots). Reading pages with the
 * page tools does not count, since every sign-in reads the site it signs in to. A run whose
 * calls were not recorded is treated as having read outside content.
 */
export async function outsideContentEnteredRun(ctx: RunContext): Promise<boolean> {
  if (!(await isRunTainted(ctx))) return false;
  if (await ctx.trust.receivedOutsideMessage()) return true;
  const calls = await ctx.deps.prisma.event.findMany({
    where: { runId: ctx.runId, type: "agent.tool.called" },
    select: { payload: true },
  });
  if (calls.length === 0) return true;
  return calls.some(({ payload }) => {
    const name = (payload as { name?: unknown } | null)?.name;
    return typeof name !== "string" || (toolResultTaintsRun(name) && !SIGN_IN_PAGE_TOOLS.has(name));
  });
}

/**
 * "Fill without asking" holds only on a strict login bot and only while nothing but the site's
 * own pages has been read in this run; otherwise the fill asks like any other.
 */
async function fillsWithoutAsking(
  ctx: RunContext,
  reference: ExternalLoginReference,
  strict: boolean,
): Promise<boolean> {
  return Boolean(reference.fillWithoutAsking && strict) && !(await outsideContentEnteredRun(ctx));
}

/**
 * Runs right after the saved-card step of a browser_act call. A model-supplied approval is always
 * dropped. A call that fills a provider login is refused early when it could not fill, and
 * otherwise asks the person every time, in every approval mode, through the saved-card channel
 * (refused in webhook runs), unless the login fills without asking on a strict login bot. An
 * approved replay keeps the approval the person saw, and only for the same login.
 */
export async function prepareExternalLoginUse(
  ctx: RunContext,
  request: ToolRequest,
  args: Record<string, unknown>,
): Promise<{ args: Record<string, unknown> } | { error: string }> {
  if (request.name !== "browser_act") return { args };
  const { externalLoginApproval: given, ...rest } = args;
  const replay = request.nextApprovedTool === request.name;
  const found = [];
  for (const [name, { code }] of filledLogins(rest.actions)) {
    const login = await providerLoginNamed(ctx.deps, ctx.run, ctx.run.id, name);
    if (login) found.push({ name, code, ...login });
  }
  if (found.length === 0) {
    if (given === undefined) return { args };
    request.effectRequest = rest;
    return { args: rest };
  }
  const [{ name, code, row, reference }] = found as [(typeof found)[number]];
  const refuse = async (result: string, error: string) => {
    await fillEvent(
      ctx,
      { stage: "card", connectionId: reference?.connection, site: row.origin, code },
      result,
    );
    return { error };
  };
  if (found.length > 1)
    return refuse("several_logins", "Fill one provider login per browser_act call.");
  if (!reference) return refuse("invalid", PROVIDER_FILL_FAILED);
  // Asked before the card: the person would approve a code the provider never makes.
  if (code && !reference.code) return refuse("no_code", NO_AUTHENTICATOR_KEY);
  if (request.cardUse)
    return refuse("with_card", "Sign in and pay with a card in separate browser_act calls.");
  if (
    rest.purchaseApproval !== undefined ||
    (await detectPurchase(ctx, request.name, { ...rest, purchaseApproval: undefined }))
  )
    return refuse("with_purchase", SIGN_IN_AND_BUY);
  const checked = await providerFillRefusal(ctx, reference, request.executionId);
  if (checked.refusal) return refuse(checked.refusal.result, checked.refusal.error);
  if (await fillsWithoutAsking(ctx, reference, checked.strict)) {
    request.effectRequest = rest;
    return { args: rest };
  }
  const site = new URL(row.origin).origin;
  const wanted = {
    name,
    site,
    connection: reference.connection,
    item: reference.item,
    ...(code && { code: true as const }),
  };
  let use: ExternalLoginApproval;
  if (replay) {
    const approved = ApprovalSchema.safeParse(given);
    if (
      !approved.success ||
      !isDeepStrictEqual(
        {
          name: approved.data.name,
          site: approved.data.site,
          connection: approved.data.connection,
          item: approved.data.item,
          ...(approved.data.code && { code: approved.data.code }),
        },
        wanted,
      )
    )
      return {
        error:
          "This signs in with a provider login the user has not approved, so nothing was typed. Call browser_act again with only that login; that asks the user.",
      };
    use = approved.data;
  } else {
    use = {
      ...wanted,
      title: row.title || new URL(site).host,
      savedAt: row.updatedAt.toISOString(),
    };
  }
  const next = { ...rest, externalLoginApproval: use };
  // The saved-card channel: asks in every mode, never saves an Always rule, refused in webhook runs.
  request.cardUse = { card: name, site, title: use.title, savedAt: use.savedAt };
  const visible = reference.fields.filter((field) => !field.hidden).map((field) => field.label);
  request.fleetSummary = {
    onceOnly: true,
    title: `Sign in to ${new URL(site).host} with ${use.title}?`,
    lines: [
      ...(checked.label ? [`From ${checked.label}`] : []),
      ...(visible.length ? [`The bot can see: ${visible.join(", ")}`] : []),
      ...(code ? ["This types the login's authenticator code."] : []),
    ],
  };
  request.effectRequest = next;
  return { args: next };
}

// One provider request per browser_act call: its steps for one login share the answer.
const perCall = new WeakMap<ToolCall, Map<string, Promise<ProviderFillAnswer>>>();

/**
 * The provider fill for one tool call, which the page tool hands to the saved-login fill. Every
 * check of `prepareExternalLoginUse` runs again, and an asked login also needs proof the person
 * approved this execution.
 */
export function providerFillFor(ctx: RunContext, call: ToolCall): ProviderFill {
  return ({ name, row, origin, reference }) => {
    const memo = perCall.get(call) ?? new Map<string, Promise<ProviderFillAnswer>>();
    perCall.set(call, memo);
    let pending = memo.get(name);
    if (!pending) {
      pending = loadProviderLogin({ ctx, call }, name, row, origin, reference).catch(
        (error: unknown) => {
          getLogger().warn("provider login could not be filled", {
            errorName: error instanceof Error ? error.name : typeof error,
          });
          return { error: PROVIDER_FILL_FAILED };
        },
      );
      memo.set(name, pending);
    }
    return pending;
  };
}

/** The person approved exactly this execution: the gate's stored, approved and claimed effect. */
function approvedHere(call: ToolCall, wanted: Omit<ExternalLoginApproval, "title">): boolean {
  const applied = call.applied;
  if (
    !applied?.duplicate ||
    applied.effect.status !== "approved" ||
    !call.claimedEffect ||
    !applied.effect.request ||
    typeof applied.effect.request !== "object"
  )
    return false;
  const stored = (applied.effect.request as Record<string, unknown>).externalLoginApproval;
  const given = ApprovalSchema.safeParse(call.args.externalLoginApproval);
  if (!given.success || !isDeepStrictEqual(stored, call.args.externalLoginApproval)) return false;
  const { title: _title, ...approved } = given.data;
  return isDeepStrictEqual(approved, wanted);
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

/**
 * One provider request for a login in a tool call, after every check of prepareExternalLoginUse
 * again and, for a login that asks, proof the person approved this execution.
 */
async function askProvider<T>(
  { ctx, call }: { ctx: RunContext; call: ToolCall },
  name: string,
  row: { id: string; updatedAt: Date },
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
  // A purchase the gate found after the card was prepared never rides on a sign-in.
  if (call.args.purchaseApproval !== undefined) {
    await event("with_purchase");
    return { error: SIGN_IN_AND_BUY };
  }
  const checked = await providerFillRefusal(ctx, reference, call.executionId);
  if (checked.refusal) {
    await event(checked.refusal.result);
    return { error: checked.refusal.error };
  }
  if (!(await fillsWithoutAsking(ctx, reference, checked.strict))) {
    const wanted = {
      name,
      site: origin,
      connection: reference.connection,
      item: reference.item,
      savedAt: row.updatedAt.toISOString(),
      // As the card was asked for the whole call: one that also types the code named it.
      ...(asksCode(call.args.actions, name) && { code: true as const }),
    };
    if (!approvedHere(call, wanted)) {
      await event("not_approved");
      return { error: NOT_APPROVED };
    }
  }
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
  // Handed to the page browser, which types it only into the saved site's page.
  await event("provided");
  return { answer };
}

function loadProviderLogin(
  at: { ctx: RunContext; call: ToolCall },
  name: string,
  row: { id: string; updatedAt: Date },
  origin: string,
  reference: ExternalLoginReference,
): Promise<ProviderFillAnswer> {
  // Exactly the item, site and request asked for, with the fields the person saved.
  // Labels exactly as saved: a reference never holds two that differ only in case.
  const expected = reference.fields.map((field) => `${field.label}\n${field.hidden}`).sort();
  return askProvider(at, name, row, origin, reference, {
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
 * The provider makes the code from the key it keeps; the checks are those of a fill, and an asked
 * login's approval must name the code.
 */
export function providerCodeFor(ctx: RunContext, call: ToolCall): ProviderCode {
  return ({ name, row, origin, reference }) =>
    askProvider({ ctx, call }, name, row, origin, reference, {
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
export async function findProviderLogin(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> },
  scope: BotSecretScope,
  name: string,
) {
  const found = await findBotSecret(deps.prisma, scope, name);
  if (!found || "hidden" in found || found.destination.auth.type !== "login") return undefined;
  const row = await deps.prisma.vaultCredential.findUnique({ where: { id: found.id } });
  if (!row) return undefined;
  const reference = parseExternalLoginReference(
    await deps.secretStore.load(row.ciphertext, row.id),
  );
  return reference ? { row, reference } : undefined;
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
