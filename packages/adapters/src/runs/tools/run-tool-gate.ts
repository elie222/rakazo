import type { AgentToolExecutionObserver, ConnectorCall } from "@rakazo/adapter-kit";
import {
  approvalEffectStatusSources,
  approvalRuleLabel,
  batchActions,
  browserRunRequiresApproval,
  classifyShellCommand,
  connectorKindFromToolName,
  connectorToolApprovalIdentity,
  decisiveActionApprovalRules,
  displayName,
  lastingWriteKind,
  planActionGate,
  repeatsDeniedAction,
  resolveActionApprovalForTools,
  SITE_SENDING_TOOLS,
  shellCommandArg,
  textEditsGiven,
  toolRequiresApproval,
  toolRequiresExplicitApproval,
} from "@rakazo/core";
import { normalizedHttpUrl, urlSite } from "@rakazo/core/egress";
import { approvalEffectKey, toolEffectIdempotencyKey } from "@rakazo/core/node/approval-effect-key";
import type { Prisma } from "@rakazo/db";
import { organizationPolicyForSpace, readJsonColumn, runSecretKind } from "@rakazo/db";
import { z } from "zod";
import type { ApprovalCardOptions } from "../../approvals/approval-ask.js";
import {
  approvalActionName,
  buildApprovalAskBlock,
  MAX_FETCH_URL_LENGTH,
  outgoingDraftForApproval,
} from "../../approvals/approval-ask.js";
import {
  approvalRequestArgs,
  approvalRequestRoute,
  approvalRoutesMatch,
  boundDirectApprovalDetails,
  DENIED_ACTION_ERROR,
  resolveDuplicateEffectGate,
  settleUncertainEffect,
  uncertainEffectResult,
} from "../../approvals/approval-effect.js";
import { scheduleApprovalExpiry } from "../../approvals/approval-expiry.js";
import {
  isAutoReviewCheckerConfigured,
  resolveAutoReviewChecker,
} from "../../approvals/auto-review.js";
import { pagePaymentPrecheck, paysWithWallet } from "../../billing/spending-gate.js";
import { resolveBotWorkspacePath } from "../../computers/screens/computer-support.js";
import { resumeDeviceInvocation } from "../../devices/execution/device-invocations.js";
import { PHONE_APP_USAGE_TOOL } from "../../devices/tools/phone-app-usage.tool-definition.js";
import { changedFilePaths, splitFileArguments } from "../../mcp/mcp-file-arguments.js";
import { reportBotMessageWait } from "../../messaging/bot-messages.js";
import { businessChatRecipient } from "../../messaging/team-chat/team-chat-messaging.js";
import { REPLY_BUSINESS_CHAT } from "../../messaging/team-chat/team-chat-tools.tool-definition.js";
import { findConnectedModelCredential } from "../../models/model-selection.js";
import { paidRequestEffect } from "../../payments/paid-request.js";
import type { PurchaseApproval } from "../../payments/purchase-gate.js";
import { PURCHASE_CHECKED_TOOLS, purchaseApprovalOf } from "../../payments/purchase-gate.js";
import { recoverNativeWrite } from "../../personal-calendar/recover-native-write.js";
import { isPersonalCheckIn } from "../../routines/strategic-initiative.js";
import { resolveCompletedSecretLeftover } from "../../secrets/run-secret.js";
import { scheduleRunSecretsExpiry } from "../../secrets/run-secrets-expiry.js";
import { watchFromTool } from "../../tools/schedule-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import {
  approvalModeForRunContext,
  nextMutatingEffectOccurrence,
  pauseForApproval,
  pauseForSecret,
  persistTurnCheckpoint,
} from "../assembly/run-context.js";
import {
  CATALOG_APPROVAL_TOOL,
  claimEffect,
  completeEffect,
  recordEffect,
  uncertainEffectError,
} from "../lifecycle/run-effects.js";
import { enqueueSteeringContinuation, renewRunLease } from "../lifecycle/run-lifecycle.js";
import { notifyRun } from "../lifecycle/run-notifications.js";
import { publishNarrationBeforeAsk } from "../lifecycle/run-progress.js";
import { locationInputRefusal, refusal } from "../turn/tool-refusal.js";
import { connectorReads, personalActionsInScope } from "./connector-reads.js";
import { writeReachesCommandControlFile } from "./run-file-links.js";
import { auditToolCall } from "./run-tool-audit.js";
import type { ToolRequest } from "./run-tool-request.js";
import { prepareScheduleUpdateApproval } from "./run-tool-request.js";
import { reviewToolCall } from "./run-tool-review.js";
import { BUILTIN_AGENT_TOOL_NAMES, READ_ONLY_AGENT_TOOLS } from "./run-tool-selection.js";
import { SUGGEST_APPROVAL_RULE } from "./run-tools-approval-rules.js";
import { emailApprovalPreview } from "./run-tools-email.js";
import { callMediaTool } from "./run-tools-files.js";
import { callPaidService } from "./run-tools-integrations.js";
import {
  USER_COMPUTER_TOOLS,
  userComputerCallRefusal,
  userComputerCardArgs,
} from "./run-tools-user-computer.js";

export type AppliedEffect = Awaited<ReturnType<typeof recordEffect>>;

const RoutineEditRequestSchema = z.object({
  expected: z.object({ prompt: z.string(), name: z.string().optional() }),
});

/** A tool call that passed its approval gate, as tool handlers receive it. */
export interface ToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly executionId: string;
  readonly observer: AgentToolExecutionObserver | undefined;
  readonly connectorCall: ConnectorCall;
  /** Idempotency key of this call's effect; also the delivery key of what it sends. */
  readonly effectKey: string;
  /** The effect recorded for this call. Read-only tools that need no approval have none. */
  readonly applied: AppliedEffect | undefined;
  readonly nextApprovedTool: string | undefined;
  /** A gated call that policy or the reviewer allowed without asking. */
  readonly bypassApproval: boolean;
  /**
   * The approved payment this call presses, counted against the user's spending limit just before
   * the press: the handler records it then, so a call that stops earlier never uses the room.
   */
  readonly spend: PurchaseApproval | undefined;
  /** This call moved its effect to executing. request_secret can hand the claim back. */
  claimedEffect: boolean;
  /** Store the result on the effect; false when it could not be stored. */
  readonly persistEffectResult: (
    result: unknown,
    tx?: Prisma.TransactionClient,
  ) => Promise<boolean>;
  /** Store the result and return it, or an uncertain-effect result when storing failed. */
  readonly finish: (result: unknown) => Promise<unknown>;
  /** Claim the effect to execute it, or return what an earlier attempt already settled. */
  readonly claimOrReturn: (from: "approved" | "intended") => Promise<unknown | undefined>;
}

export type ToolHandler = (ctx: RunContext, call: ToolCall) => Promise<unknown>;
export type ToolHandlers = Record<string, ToolHandler>;

type GateOutcome = { result: unknown; replayed?: true } | { call: ToolCall };

/**
 * Decide whether a resolved call runs, asks the owner, is reviewed, or is refused, and record
 * the effect it claims. Returns the result to hand back when the call stops here.
 */
export async function gateToolCall(
  ctx: RunContext,
  request: ToolRequest,
  observer: AgentToolExecutionObserver | undefined,
): Promise<GateOutcome> {
  const { deps, run, runId, context } = ctx;
  const { name, executionId, resolvedTool, nextApprovedTool, approvedEffectKey } = request;
  let { connectorCall } = request;
  const { replayEffectToolName } = request;
  let { args, effectRequest } = request;
  const viaConnector = !BUILTIN_AGENT_TOOL_NAMES.has(name);
  // Install config is immutable per route. Catalog calls use the resolved tool’s effect.
  const connectorTool = viaConnector ? (resolvedTool ?? ctx.tools.connector.get(name)) : undefined;
  // A batch tool names the actions it runs in its arguments, so rules and the read/write
  // check look at each action, never the batch tool. An entry naming no action asks.
  const batch = connectorTool?.batch ? batchActions(connectorTool.batch, args) : undefined;
  const approvalScope = connectorTool?.batch?.approvalScope;
  if (approvalScope) {
    const binding = batch?.complete
      ? await approvalScope.resolve(batch.actions, context.signal)
      : undefined;
    if (context.signal.aborted) return { result: pauseForApproval(ctx) };
    if (!binding) {
      return {
        result: refusal(
          "connector_actions_unresolved",
          "Could not verify every action on this connection.",
        ),
      };
    }
    connectorCall = { ...connectorCall, approvalBinding: binding };
  }
  const unidentifiedAction = Boolean(batch && !batch.complete);
  const { name: approvalName, aliases: approvalAliases } = connectorToolApprovalIdentity(
    name,
    connectorCall.route,
    connectorTool?.previousName,
  );
  const attachesScreenshot = name === "attach_file" && args.screenshot === true;
  const approvalToolNames = batch?.actions.length
    ? batch.actions
    : [approvalName, ...(attachesScreenshot ? ["computer_observe"] : [])];
  const explicitApproval =
    toolRequiresExplicitApproval(name) || connectorTool?.explicitApproval === true;
  const { toolDiscoveryRead, declaredReadOnlyFor, vettedReadFor, vettedRead } =
    await connectorReads(ctx, connectorCall, connectorTool, batch, approvalName, name);
  const personal = isPersonalCheckIn(run);
  const draft =
    personal && connectorTool
      ? outgoingDraftForApproval(name, connectorTool, args, ctx.secrets)?.values
      : undefined;
  const personalDraft = draft?.kind === "email" && !!draft.body.trim();
  if (
    personal &&
    !toolDiscoveryRead &&
    (unidentifiedAction ||
      !personalActionsInScope(ctx, connectorTool, approvalToolNames) ||
      (!personalDraft && (explicitApproval || !approvalToolNames.every(vettedRead))))
  ) {
    return {
      result: refusal("check_in_read_only", "Use only verified reads or editable replies."),
    };
  }
  const connectorProviders = ctx.tools.connectedPlugins.map((plugin) => plugin.provider);
  const connectorKind = connectorKindFromToolName(approvalName, connectorProviders);
  const watch = name === "schedule_create" ? watchFromTool(args.watch) : undefined;
  const urlWatch = watch?.kind === "http" || watch?.kind === "restock";
  // paid_request with only a purchase id sends the request its approval already named.
  const paidRequestToSite = name === "paid_request" && args.url !== undefined;
  const sendsToSite =
    urlWatch || (SITE_SENDING_TOOLS.has(name) && (name !== "paid_request" || paidRequestToSite));
  const fetchUrl = sendsToSite
    ? normalizedHttpUrl(String(urlWatch ? watch.url : (args.url ?? "")))
    : undefined;
  const fetchSite = fetchUrl ? urlSite(fetchUrl) : undefined;
  if (sendsToSite && !fetchSite)
    return { result: refusal("fetch_url_invalid", "url must be an http(s) URL") };
  if (fetchUrl && fetchUrl.length > MAX_FETCH_URL_LENGTH)
    return {
      result: refusal(
        "fetch_url_too_long",
        `url must be at most ${MAX_FETCH_URL_LENGTH} characters`,
      ),
    };
  // The card, the stored effect and the request all use the URL the gate checked.
  if (fetchUrl) {
    args = urlWatch ? { ...args, watch: { ...watch, url: fetchUrl } } : { ...args, url: fetchUrl };
    effectRequest = name === "paid_request" ? paidRequestEffect(args) : args;
  }
  if (name === REPLY_BUSINESS_CHAT) {
    const conversation = ctx.thread.externalConversationId
      ? await deps.prisma.externalConversation?.findFirst({
          where: {
            id: ctx.thread.externalConversationId,
            spaceId: run.spaceId,
            botId: ctx.bot.id,
          },
          select: { externalKey: true, displayName: true },
        })
      : null;
    if (!conversation) {
      return {
        result: refusal(
          "business_chat_required",
          "Only a Telegram Business conversation can be answered here.",
        ),
      };
    }
    const trustedTo = businessChatRecipient(conversation);
    if (args.to !== trustedTo) {
      args = { ...args, to: trustedTo };
      effectRequest = args;
    }
  }

  const mode = await approvalModeForRunContext(ctx);
  const isShellTool = name === "shell" || name === "user_computer_shell";
  const shellCommand = isShellTool ? shellCommandArg(args) : undefined;
  if (shellCommand !== undefined && args.command !== shellCommand) {
    args = { ...args, command: shellCommand };
    effectRequest = args;
  }
  const shellVerdict = shellCommand !== undefined ? classifyShellCommand(shellCommand) : undefined;
  if (shellVerdict?.tier === "blocked") {
    return {
      result: refusal(
        "shell_command_blocked",
        shellVerdict.blockReason ?? "This command is blocked.",
      ),
    };
  }
  const browserRunConsequential =
    name === "browser_run" && typeof args.code === "string"
      ? browserRunRequiresApproval(args.code)
      : false;
  const writeFilePath = name === "write_file" && args.path != null ? String(args.path) : undefined;
  if (writeFilePath !== undefined && args.path !== writeFilePath) {
    args = { ...args, path: writeFilePath };
    effectRequest = args;
  }
  // Judged on where the write lands, so links, separate git dirs, and shell rc files still ask.
  const writesCommandControl =
    writeFilePath !== undefined &&
    (await writeReachesCommandControlFile(
      deps.sandbox,
      await ctx.computer.get("tool", name),
      resolveBotWorkspacePath(ctx.computer.mode, ctx.bot.id, writeFilePath),
      context,
    ));
  const { purchase, cardUse, loginUse } = request;
  // Saved logins that ask first require the owner on every use, like saved cards.
  const paying = Boolean(purchase) || Boolean(cardUse) || Boolean(loginUse);
  const requiresApprovalByDefault =
    personalDraft ||
    request.heldForApproval ||
    paying ||
    paidRequestToSite ||
    (name === "shell" && shellVerdict?.tier === "consequential") ||
    browserRunConsequential ||
    writesCommandControl ||
    lastingWriteKind({ toolName: name, args }) === "routine" ||
    // Even a read can send arbitrary data in a query, an ID or a batch payload.
    (viaConnector && !toolDiscoveryRead && Object.keys(connectorCall.args).length > 0) ||
    explicitApproval ||
    unidentifiedAction ||
    (!toolDiscoveryRead &&
      approvalToolNames.some((toolName) =>
        toolRequiresApproval(
          toolName,
          viaConnector,
          declaredReadOnlyFor(toolName),
          vettedReadFor(toolName),
        ),
      ));
  // A reviewed call still fails closed when its review errors, and keeps its approval key.
  const gated = requiresApprovalByDefault;
  // In Ask and Auto these ask a person every time, whatever started the run.
  const mandatoryInAnyRun = personalDraft || paying || explicitApproval;
  const resolvedRules = resolveActionApprovalForTools({
    tools: approvalToolNames.map((toolName) => ({
      name: toolName,
      aliases: toolName === approvalName ? approvalAliases : undefined,
      connectorKind:
        toolName === approvalName
          ? connectorKind
          : connectorKindFromToolName(toolName, connectorProviders),
      readOnly: declaredReadOnlyFor(toolName),
      vettedRead: vettedReadFor(toolName),
      connectionId: approvalScope?.connectionId,
      connectionRevision: approvalScope?.connectionRevision,
    })),
    wrapper: batch
      ? {
          name,
          connectorKind,
          aliases: approvalName === name ? undefined : [approvalName],
          forceAsk: Boolean(approvalScope),
        }
      : undefined,
    site: fetchSite,
    commands: shellVerdict?.commandKeys,
    consequentialCommands: shellVerdict?.consequentialCommandKeys,
    commandsAllowStanding: shellVerdict?.allowsStandingCommandRule,
    rules: await ctx.trust.loadApprovalRules(),
  });
  const approvalResolved =
    unidentifiedAction && resolvedRules.decision === "allow"
      ? { ...resolvedRules, decision: "ask" as const }
      : resolvedRules;
  const reviewable = mode === "auto" && !mandatoryInAnyRun;
  const injectedReview = reviewable ? deps.autoReview : undefined;
  const reviewSettings = !reviewable || injectedReview ? null : await ctx.trust.loadApprovalModel();
  const memberChecker = reviewSettings?.primarySource === "member";
  const checker = !reviewable
    ? undefined
    : reviewSettings
      ? reviewSettings.primary
        ? {
            provider: reviewSettings.primary.provider,
            model: reviewSettings.primary.modelId,
            thinkingLevel: reviewSettings.primary.thinkingLevel,
            credentialId: reviewSettings.primary.credentialId,
            creditOfferingId: reviewSettings.primary.creditOfferingId,
          }
        : null
      : resolveAutoReviewChecker();
  const checkerConfigured =
    reviewable &&
    (Boolean(injectedReview) ||
      memberChecker ||
      Boolean(reviewSettings?.backups.length) ||
      (checker
        ? isAutoReviewCheckerConfigured({ checker }) ||
          Boolean(
            await findConnectedModelCredential(
              deps.prisma,
              deps.secretStore,
              { userId: run.userId, spaceId: run.spaceId },
              checker.provider,
            ),
          )
        : false));
  const denied = approvalResolved.decision === "deny";
  const plan = planActionGate({
    resolved: approvalResolved,
    // A suggested rule changes what the owner approves, so it waits for them even in Never ask.
    mode: personalDraft || (name === SUGGEST_APPROVAL_RULE && mode === "never") ? "ask" : mode,
    mandatory: mandatoryInAnyRun,
    consequential: requiresApprovalByDefault,
    checkerConfigured,
    purchase: paying,
  });
  if (plan === "deny") {
    await auditToolCall(ctx, name, "denied", { reason: denied ? "rule" : "never_asks" });
    return {
      result: refusal(
        "approval_denied",
        denied
          ? `${name} is blocked in this space${blockingRuleSuffix(approvalResolved)}. Don't try it another way; tell the user it's blocked.`
          : "The MCP connection changed and needs fresh approval. This space is set to Never ask.",
      ),
    };
  }
  const needsApprovalEarly = plan === "ask" || plan === "judge";
  if (
    needsApprovalEarly &&
    USER_COMPUTER_TOOLS.has(name) &&
    nextApprovedTool !== name &&
    !approvedEffectKey
  ) {
    const rejected = await userComputerCallRefusal(ctx, name, args);
    if (rejected) {
      await auditToolCall(ctx, name, "denied", { reason: rejected.reason });
      return { result: refusal(rejected.reason, rejected.message) };
    }
  }
  // A pay click counts against the user's spending limit, unless it pays with a wallet purchase,
  // which was counted when it was requested. One the limit refuses is refused before the card; the
  // handler counts it for good just before the press.
  const spends = purchase && !paysWithWallet(args) ? purchase : undefined;
  if (spends && nextApprovedTool !== name) {
    const spender = {
      userId: run.userId,
      spaceId: run.spaceId,
      botId: ctx.bot.id,
      threadId: ctx.thread.id,
    };
    const refused = await pagePaymentPrecheck(deps.prisma, spender, spends);
    if (refused) {
      await auditToolCall(ctx, name, "denied", { reason: "spending_limit" });
      return { result: refusal("spending_limit", refused) };
    }
  }
  let reviewReason: string | undefined;
  let gateDecision: "ask" | "allow" = plan === "ask" ? "ask" : "allow";
  // The save validates an allowed edit directly. A call that can produce a card
  // needs the same validation and its before-values before the effect is stored.
  if (name === "schedule_update" && needsApprovalEarly && nextApprovedTool !== name) {
    const refused = await prepareScheduleUpdateApproval(ctx, request);
    if (refused) return { result: refused };
    effectRequest = request.effectRequest;
  }
  // An approved replay keeps its key if the policy changed. A capture also needs a
  // stable key when a retry treats the run as tainted and starts requiring approval.
  const usesApprovalKey =
    nextApprovedTool ||
    attachesScreenshot ||
    name === "request_secret" ||
    needsApprovalEarly ||
    gated;
  // Preparation can replace the original input with a routed call or a stored approval.
  const blocked = locationInputRefusal(ctx, [args, connectorCall.args, effectRequest]);
  if (blocked) return { result: blocked };
  // Count before choosing a key so an approved replay (occurrence 0 / base
  // key) cannot collide with a later identical-args call in this attempt.
  // request_secret stays single-use: retries must reuse the same card. A code is the exception:
  // a wrong or expired one needs a new card, so each request counts, and a retry still finds its
  // own through the saved turn.
  const occurrence =
    (name === "request_secret" && args.oneTimeCode === undefined) || name === "connect_app"
      ? 0
      : nextMutatingEffectOccurrence(
          ctx,
          replayEffectToolName,
          args,
          executionId,
          approvedEffectKey,
        );
  // An approved replay claims the row the user approved. A derived key can differ
  // (another call's occurrence count), which would ask again and strand the approval.
  const effectKey =
    approvedEffectKey ??
    (usesApprovalKey && occurrence === 0
      ? approvalEffectKey(runId, replayEffectToolName, args)
      : toolEffectIdempotencyKey(runId, replayEffectToolName, args, occurrence));
  // Connector read-only hints must not bypass approval, review, or replay decisions.
  const transient =
    (READ_ONLY_AGENT_TOOLS.has(name) || toolDiscoveryRead) &&
    plan === "allow" &&
    nextApprovedTool !== name &&
    !approvedEffectKey;
  const applied = transient
    ? undefined
    : await recordEffect(
        deps,
        run,
        replayEffectToolName,
        effectKey,
        effectRequest,
        executionId,
        ctx.state.effects.consumedIds,
        batch &&
          (batch.complete
            ? batch.actions.map((action) =>
                approvalScope
                  ? {
                      connectionId: approvalScope.connectionId,
                      path: action,
                      connectionName: approvalScope.connectionName,
                      ...(approvalScope.connectionRevision === undefined
                        ? {}
                        : {
                            connectionRevision: approvalScope.connectionRevision,
                          }),
                    }
                  : action,
              )
            : []),
        ctx.state.effects.freshChat,
      );

  if (
    approvalScope?.connectionRevision !== undefined &&
    applied?.duplicate &&
    (applied.effect.status === "intended" || applied.effect.status === "approved") &&
    !approvalRoutesMatch(
      approvalRequestRoute(applied.effect.request, CATALOG_APPROVAL_TOOL),
      approvalRequestRoute(effectRequest, CATALOG_APPROVAL_TOOL),
    )
  ) {
    return {
      result: refusal(
        "connector_connection_changed",
        "The MCP connection changed before the call could run.",
      ),
    };
  }

  // Refuse a repeat of a tool the user denied earlier in this run. Refusals carry a result,
  // so only real denies match. A stored row is checked only while it still waits for an
  // answer. web_fetch and secret_request target one site per call; request_secret and
  // connect_app name their own target.
  // Browsing goes on after a denied purchase: a purchase is checked against earlier denied purchases
  // on the same site, and other page work against earlier denied page work that bought nothing.
  const pageAction = PURCHASE_CHECKED_TOOLS.has(name);
  const repeatChecked =
    applied &&
    (!applied.duplicate || applied.effect.status === "intended") &&
    !["web_fetch", "secret_request", "request_secret", "connect_app"].includes(name);
  const deniedEarlier = repeatChecked
    ? (
        await deps.prisma.externalEffect.findMany({
          where: { runId, status: "denied", kind: replayEffectToolName },
          select: { request: true, result: true },
        })
      ).flatMap((effect) =>
        effect.result == null &&
        (!pageAction ||
          purchaseApprovalOf(
            (effect.request as { purchaseApproval?: unknown } | null)?.purchaseApproval,
          )?.site === purchase?.site)
          ? [
              boundDirectApprovalDetails(effect.request, CATALOG_APPROVAL_TOOL)?.args ??
                effect.request,
            ]
          : [],
      )
    : [];
  if (
    applied &&
    repeatsDeniedAction({ toolName: replayEffectToolName, args, denied: deniedEarlier })
  ) {
    await deps.prisma.externalEffect.updateMany({
      where: { id: applied.effect.id, status: approvalEffectStatusSources("denied") },
      data: { status: "denied", result: { refused: "repeat" } },
    });
    return { result: refusal("action_denied_repeat", DENIED_ACTION_ERROR) };
  }

  // The effect pins the prompt used for the preview. Auto Review and the eventual write must
  // use that same prompt, even when an earlier attempt already recorded a verdict.
  const routineBaseline =
    name === "schedule_update" && textEditsGiven(args.promptEdits) && needsApprovalEarly && applied
      ? readJsonColumn(
          RoutineEditRequestSchema,
          applied.effect.request,
          { table: "ExternalEffect", column: "request", id: applied.effect.id },
          "reject",
        ).expected
      : undefined;
  const runAutoReview = async () => {
    const judged = await reviewToolCall(ctx, {
      name,
      args,
      routinePrompt: routineBaseline?.prompt,
      connectorKind,
      // Owner-computer tools run on the user's machine, not the bot's disposable sandbox,
      // so they use the general Auto Review rubric rather than OWN_COMPUTER_PASS.
      ownComputerAction: false,
      matchingRules: approvalResolved.matchingRules,
      gated,
      applied,
      injectedReview,
      checker,
      reviewSettings,
      memberChecker,
    });
    if (!judged) {
      gateDecision = "ask";
      return;
    }
    reviewReason = judged.reason;
    gateDecision = judged.decision;
  };

  const emailPreview =
    name === "send_email" && applied?.effect.status === "intended"
      ? await emailApprovalPreview(ctx, args)
      : undefined;
  if (emailPreview) gateDecision = "ask";
  else if (applied && plan === "judge") {
    if (!applied.duplicate) {
      await runAutoReview();
    } else {
      const priorDecision = applied.effect.reviewDecision;
      if (priorDecision === "ask" || priorDecision === "error") {
        reviewReason =
          typeof applied.effect.reviewReason === "string" ? applied.effect.reviewReason : undefined;
        gateDecision = "ask";
      } else if (priorDecision === "pass") {
        reviewReason =
          typeof applied.effect.reviewReason === "string" ? applied.effect.reviewReason : undefined;
        gateDecision = "allow";
      } else {
        await runAutoReview();
      }
    }
  } else if (applied?.duplicate && plan === "ask") {
    gateDecision = "ask";
  }
  if (context.signal.aborted) return { result: pauseForApproval(ctx) };

  const needsApproval = gateDecision === "ask";
  const call = createToolCall(ctx, {
    name,
    args: routineBaseline && !needsApproval ? { ...args, expected: routineBaseline } : args,
    executionId,
    observer,
    connectorCall,
    effectKey,
    applied,
    nextApprovedTool,
    bypassApproval: gateDecision === "allow" && gated,
    spend: spends,
  });
  const card = {
    ...(emailPreview ? { emailPreview } : {}),
    reviewReason,
    summary: request.fleetSummary,
    batch: connectorTool?.batch,
    // A standing rule from this card would allow attachments without changing screen permissions,
    // or whitelist a broad shell wrapper/subshell or arbitrary Python execution in browser_run.
    onceOnly:
      personalDraft ||
      explicitApproval ||
      attachesScreenshot ||
      (name === "shell" && !shellVerdict?.allowsStandingCommandRule) ||
      browserRunConsequential,
    shellCommands:
      name === "shell" && shellVerdict?.allowsStandingCommandRule
        ? shellVerdict.consequentialCommandKeys
        : undefined,
    route: connectorTool?.route,
    outgoingDraft: connectorTool?.outgoingDraft,
    allowOutgoingDraft:
      name === REPLY_BUSINESS_CHAT ||
      (Boolean(
        name === "send_email" ||
          connectorTool?.outgoingDraft ||
          connectorTool?.batch?.outgoingDrafts,
      ) &&
        (personalDraft || ctx.source.ownerStartedRun) &&
        !ctx.source.messagingChannelRun &&
        !ctx.thread.groupId),
  };

  if (applied?.duplicate) {
    const gate = resolveDuplicateEffectGate(applied.effect, name);
    if (gate.action === "return") {
      if (name === "request_secret") {
        const replacementSecret = await deps.prisma.secret.findFirst({
          where: {
            spaceId: run.spaceId,
            userId: run.userId,
            kind: runSecretKind(runId),
          },
          select: { id: true, createdAt: true },
        });
        if (!replacementSecret) return { result: gate.result, replayed: true };
        // Crash between persist and delete leaves the same OTP row. Do not
        // resubmit it to the connector; only newer rows are replacements.
        const effectUpdatedAt = applied.effect.updatedAt;
        if (
          !(effectUpdatedAt instanceof Date) ||
          resolveCompletedSecretLeftover({
            secretCreatedAt: replacementSecret.createdAt,
            effectUpdatedAt,
          }) === "drop_leftover"
        ) {
          await deps.prisma.secret.delete({
            where: { id: replacementSecret.id },
          });
          return { result: gate.result, replayed: true };
        }
      } else {
        return { result: gate.result, replayed: true };
      }
    }
    if (gate.action === "paused") {
      if (name === "request_secret") {
        const current = await deps.prisma.run.findUnique({
          where: { id: runId },
          select: { status: true },
        });
        if (current?.status === "waiting_input") {
          return { result: pauseForSecret(ctx) };
        }
        // An intended secret request resumes protected entry below, including
        // recovery after action approval but before the card was committed.
      } else if (!needsApproval) {
        const early = await call.claimOrReturn("intended");
        if (early !== undefined) return { result: early, replayed: true };
      } else {
        const current = await deps.prisma.run.findUnique({
          where: { id: runId },
          select: { status: true },
        });
        if (current?.status === "waiting_input") {
          return { result: pauseForApproval(ctx) };
        }
        return { result: await requestApproval(ctx, call, card) };
      }
    } else if (gate.action === "uncertain") {
      return {
        result: await settleToolUncertainty(ctx, call, applied.effect.id, gate.toolName),
        replayed: true,
      };
    } else if (gate.action === "execute") {
      const early = await call.claimOrReturn("approved");
      if (early !== undefined) return { result: early, replayed: true };
    }
  } else if (needsApproval && applied) {
    return { result: await requestApproval(ctx, call, card) };
  } else if ((call.bypassApproval || attachesScreenshot) && applied) {
    const early = await call.claimOrReturn("intended");
    if (early !== undefined) return { result: early, replayed: true };
  }
  // A desktop action or a command can change the page the page browser last reported.
  if (name === "open_path" || name === "launch_app" || name === "computer_act" || name === "shell")
    ctx.state.pageUrlUncertain = true;
  return { call };
}

function blockingRuleSuffix(resolved: ReturnType<typeof resolveActionApprovalForTools>): string {
  const labels = decisiveActionApprovalRules(resolved).map((rule) => {
    const value = rule.matchValue.trim().replace(/\s+/g, " ");
    return JSON.stringify(
      approvalRuleLabel(
        rule.matchKind === "connection_tool" ? rule : { ...rule, matchValue: value },
      ),
    );
  });
  if (labels.length === 0) return "";
  return ` by the saved ${labels.length === 1 ? "rule" : "rules"} ${labels.join(", ")}`;
}

function createToolCall(
  ctx: RunContext,
  fields: Omit<ToolCall, "claimedEffect" | "persistEffectResult" | "finish" | "claimOrReturn">,
): ToolCall {
  const { deps } = ctx;
  const { name, args, applied } = fields;
  const call: ToolCall = {
    ...fields,
    claimedEffect: false,
    persistEffectResult: (result, tx) =>
      applied
        ? completeEffect(
            tx ?? deps.prisma,
            applied.effect.id,
            call.claimedEffect ? "executing" : "intended",
            result,
          )
        : Promise.resolve(true),
    finish: async (result) =>
      (await call.persistEffectResult(result)) ? result : uncertainEffectResult(name, args),
    claimOrReturn: async (from) => {
      if (await claimEffect(deps, ctx.runId, applied!.effect.id, from)) {
        call.claimedEffect = true;
        return undefined;
      }
      const current = await deps.prisma.externalEffect.findUnique({
        where: { id: applied!.effect.id },
      });
      if (current) {
        const retryGate = resolveDuplicateEffectGate(current, name);
        if (retryGate.action === "return") return retryGate.result;
        if (retryGate.action === "uncertain") {
          return settleToolUncertainty(ctx, call, applied!.effect.id, name);
        }
      }
      throw uncertainEffectError(name);
    },
  };
  return call;
}

async function settleToolUncertainty(
  ctx: RunContext,
  call: ToolCall,
  effectId: string,
  toolName: string,
) {
  const native = await recoverNativeWrite(ctx, call);
  if (native && (await completeEffect(ctx.deps.prisma, effectId, "executing", native)))
    return native;
  if (call.name === "generate_image" || call.name === "generate_video") {
    const recovered = await callMediaTool(ctx, call, true);
    if (
      recovered !== undefined &&
      (await completeEffect(ctx.deps.prisma, effectId, "executing", recovered))
    )
      return recovered;
  }
  if (call.name === PHONE_APP_USAGE_TOOL) {
    // The phone's answer or the expiry settles the effect; a restarted run waits for it.
    const recovered = await resumeDeviceInvocation(ctx.deps, effectId, ctx.context.signal);
    if (recovered !== undefined) return recovered;
  }
  if (call.name === "service_call") {
    const recovered = await callPaidService(ctx, call).catch(() => undefined);
    // Only an answer the provider settled carries a cost; anything else stays uncertain.
    if (
      recovered &&
      "cost_usd" in recovered &&
      (await completeEffect(ctx.deps.prisma, effectId, "executing", recovered))
    )
      return recovered;
  }
  return settleUncertainEffect(ctx.deps.prisma, effectId, toolName, call.args);
}

/** Ask the owner through an approval card. Parallel calls share the first call's pause. */
function requestApproval(ctx: RunContext, call: ToolCall, card: ApprovalCardOptions) {
  const { approval } = ctx.state;
  // Parallel calls can need approval at once. Only the first saves the turn and shows
  // its card; the others wait for that pause. Otherwise a later call's save could make
  // the turn resume a call other than the one the user approved.
  if (approval.request) return approval.request.then(() => pauseForApproval(ctx));
  // A card that failed to show paused nothing, so a later call may ask again.
  const request = showApprovalCard(ctx, call, card).catch((error: unknown) => {
    approval.request = undefined;
    throw error;
  });
  approval.request = request;
  return request;
}

/** The call's files that changed since this run last asked to send them. */
async function changedCallFiles(ctx: RunContext, { args, applied }: ToolCall) {
  if (!applied || splitFileArguments(args).files.length === 0) return [];
  const earlier = await ctx.deps.prisma.externalEffect.findMany({
    where: { runId: ctx.runId, kind: applied.effect.kind, id: { not: applied.effect.id } },
    orderBy: { createdAt: "desc" },
    select: { request: true },
  });
  return changedFilePaths(
    args,
    earlier.map(({ request }) => approvalRequestArgs(request, CATALOG_APPROVAL_TOOL)),
  );
}

async function showApprovalCard(ctx: RunContext, call: ToolCall, card: ApprovalCardOptions) {
  const { deps, run, runId, bot, thread } = ctx;
  const { name, args, executionId, applied } = call;
  if (!(await renewRunLease(deps, runId, ctx.workerId, ctx.fence))) {
    // Another worker owns the run now; exit without leaving a local pause card.
    return pauseForApproval(ctx);
  }
  if (ctx.replyMode === "chat") {
    // Keep narration above the card so it reads as context for the approval.
    await publishNarrationBeforeAsk(ctx);
  }
  await ctx.computer.checkpoint.flush();
  await persistTurnCheckpoint(ctx, executionId);
  await ctx.settleRunningHelpers();
  const cardArgs = USER_COMPUTER_TOOLS.has(name)
    ? await userComputerCardArgs(ctx, name, args)
    : args;
  const paused = await deps.events.pauseRunForInput({
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId,
    attemptId: ctx.attempt.id,
    leaseOwner: ctx.workerId,
    leaseFence: ctx.fence,
    onPaused: async (tx) => {
      await scheduleRunSecretsExpiry(deps.jobs, runId)(tx);
      await scheduleApprovalExpiry(deps.jobs, tx, {
        trigger: run.trigger,
        runId,
        effectId: applied!.effect.id,
      });
    },
    blocks: [
      buildApprovalAskBlock(
        applied!.effect.id,
        name,
        name === "update_bot" && "previousInstructions" in args
          ? { ...args, botId: bot.id }
          : cardArgs,
        ctx.secrets,
        {
          ...card,
          changedFiles: await changedCallFiles(ctx, call),
          onceOnly:
            card.onceOnly ||
            !(await organizationPolicyForSpace(deps.prisma, run.spaceId)).allowPermanentApprovals,
        },
      ),
    ],
  });
  // Lost the lease. Pausing without a card would strand the run.
  if (!paused) {
    throw new Error("Could not pause this run for approval; try sending again.");
  }
  if (isPersonalCheckIn(run) && card.allowOutgoingDraft)
    deps.analytics?.capture(
      run.userId,
      { name: "proactive_draft_requested" },
      { id: applied!.effect.id, at: new Date() },
    );
  await enqueueSteeringContinuation(deps, paused.continuationRunId);
  await reportBotMessageWait(deps, run, bot, `approve ${name}`, ctx.attempt.id);
  await notifyRun(deps, run, {
    kind: "help",
    title: `${displayName(bot.name, "Bot")} needs approval`,
    // Only the action, with no verb: the card's title can name a recipient or subject, and a call
    // can decline rather than allow, so both stay on the card.
    body: approvalActionName(name, args, card.batch, ctx.secrets),
    botId: bot.id,
    threadId: thread.id,
  });
  return pauseForApproval(ctx);
}
