import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  BrowserProvider,
  ComputerObservation,
  ComputerRef,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { SandboxCwdMissingError } from "@rakazo/adapter-kit";
import type { ComputerCommand } from "@rakazo/contracts";
import { COMPUTER_COMMAND_OUTPUT_MAX_CHARS } from "@rakazo/contracts";
import {
  classifyShellCommand,
  READ_ONLY_GIT_ENVIRONMENT,
  redactSecrets,
  shellCommandArg,
} from "@rakazo/core";
import { sandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { RunHistoryWriteError, releasePayment } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { recordPagePayment } from "../../billing/spending-gate.js";
import { getActiveTeachingSession } from "../../bots/teaching-session.js";
import { hydrateSyncedBrowserSession } from "../../browser/browser-sync-hydrate.js";
import {
  browserActFromTool,
  browserNavigateFromTool,
  browserResultForModel,
  browserRunFromTool,
  browserSnapshotFromTool,
  redactBrowserResult,
} from "../../browser/browser-tools.js";
import { BACKGROUND_WORK_LAUNCH } from "../../computers/computer-idle.js";
import { nativeShellCommandArgv } from "../../computers/host/native-shell.js";
import { redactShellStreams } from "../../computers/sandbox/agent-environment.js";
import { sandboxKindCapabilities } from "../../computers/sandbox/sandbox-kind-capabilities.js";
import {
  isRunningShellCommand,
  observeShellCommand,
  SHELL_STILL_RUNNING_NOTICE,
} from "../../computers/sandbox/shell-command-stream.js";
import { withComputerScreenAvailability } from "../../computers/screens/computer-screens.js";
import {
  displayBotWorkspacePath,
  resolveBotUploadPath,
  resolveBotWorkspaceCwd,
  resolveBotWorkspacePath,
  teamBotWorkspaceDirectory,
} from "../../computers/screens/computer-support.js";
import {
  advanceUnchangedVisualGuard,
  computerVisualActionKey,
  observationToolResult,
  parseComputerActions,
  unchangedVisualActionBlocked,
  unchangedVisualLoopToolResult,
  unchangedVisualStreakAfterPageBrowser,
} from "../../computers/screens/computer-tools.js";
import { providerCodeFor, providerFillFor } from "../../credential-providers/external-login-use.js";
import { credentialProxyEnvironment } from "../../credential-proxy/credential-proxy-shell.js";
import { purchaseApprovalOf } from "../../payments/purchase-gate.js";
import {
  resolvePurchaseCardFill,
  resolvePurchasePayTokenFill,
} from "../../payments/purchase-service.js";
import {
  desktopGuardApplies,
  desktopGuardRefusalMessage,
  protectedComputerLifecycleRefusal,
} from "../../providers/computer/desktop/desktop-command-guard.js";
import {
  findSiteLogins,
  LOGIN_CODE_CHANGED,
  loginCodeClaim,
  resolveCodeFill,
  resolveLoginFill,
  resolveVaultCardFill,
  shellCommandEnvironment,
} from "../../secrets/bot-secrets.js";
import {
  LOGIN_CODE_FIELD,
  vaultCardUseOf,
  vaultLoginUseOf,
} from "../../secrets/vault/vault-card-use.js";
import type { RunContext } from "../assembly/run-context.js";
import { addRunSecrets, recordVaultUse } from "../assembly/run-context.js";
import { builtinOffered } from "../assembly/run-instructions.prompt.js";
import { computerScreenToolResult } from "../lifecycle/run-lifecycle.js";
import { awaitScreenTurn } from "../turn/screen-turn.js";
import { DESKTOP_HELD_FOR_TAKEOVER_MESSAGE } from "../turn/takeover-resume.prompt.js";
import { settleMsArg } from "../turn/tool-text.js";
import { auditToolCall } from "./run-tool-audit.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import { screenOpeningTool } from "./run-tool-selection.js";
import { shellCwdMissingError, shellNoDisplayNotice } from "./run-tools-computer.prompt.js";

function appendComputerCommand(ctx: RunContext, payload: ComputerCommand) {
  const { deps, run, runId, bot, thread } = ctx;
  return (
    deps.events
      .append({
        spaceId: run.spaceId,
        threadId: thread.id,
        botId: bot.id,
        runId,
        type: "computer.command",
        payload,
      })
      // The Activity feed is a view; losing an entry must not fail the tool.
      // Output that arrives after the run was cancelled has no history to join.
      .catch((error: unknown) => {
        if (!(error instanceof RunHistoryWriteError)) {
          getLogger().error("computer command event", error);
        }
      })
  );
}

/** Record a finished file/app action for the terminal's Activity view. */
export function recordComputerAction(
  ctx: RunContext,
  call: ToolCall,
  kind: Exclude<ComputerCommand["kind"], "shell">,
  target: string,
  outcome: { error?: string; bytes?: number } = {},
) {
  return appendComputerCommand(ctx, {
    executionId: call.executionId,
    kind,
    command: redactSecrets(target, ctx.secrets),
    cwd: ".",
    status: "done",
    exitCode: outcome.error ? 1 : 0,
    output: outcome.error ? redactSecrets(outcome.error, ctx.secrets) : "",
    ...(outcome.bytes === undefined ? {} : { bytes: outcome.bytes }),
  });
}

function formatObservation(
  ctx: RunContext,
  observation: Awaited<ReturnType<SandboxProvider["observe"]>>,
  note?: string,
  visualActionKey?: string,
) {
  const { screen } = ctx.state;
  const guard = advanceUnchangedVisualGuard(
    screen.unchangedVisualStreak,
    observation.frameId,
    visualActionKey,
  );
  screen.unchangedVisualStreak = guard.streak;
  // A browser window's title is the page title, which can echo a signed-in username.
  const activeWindow = observation.activeWindow;
  const result = observationToolResult(
    activeWindow?.title
      ? {
          ...observation,
          activeWindow: {
            ...activeWindow,
            title: redactSecrets(activeWindow.title, ctx.secrets),
          },
        }
      : observation,
    note,
    screen.lastFrameId,
    visualActionKey ? { unchangedVisualCount: guard.streak.count } : undefined,
  );
  screen.lastFrameId = observation.frameId;
  screen.turn.mustLook = false;
  return result;
}

/**
 * Wait for this bot's turn on its screen, or say why it may not use it now. A person's lease
 * counts until it is cleared, which happens only after the provider has stopped their input, even
 * once it has lapsed. Looking (a screenshot or snapshot) is how the bot catches up after a person
 * used the screen.
 */
async function screenBlocked(ctx: RunContext, look = false): Promise<string | undefined> {
  if (ctx.computer.heldForTakeover) return DESKTOP_HELD_FOR_TAKEOVER_MESSAGE;
  // A member's own computer is held only by that member's lesson.
  const { stored } = ctx.computer;
  const teacher = stored.scope === "member" ? stored.userId : null;
  if (await getActiveTeachingSession(ctx.deps.prisma, ctx.run.spaceId, ctx.run.botId, teacher)) {
    return "Teaching is in progress. Stop teaching before using the computer.";
  }
  const { signal } = ctx.context;
  return awaitScreenTurn({
    turn: ctx.state.screen.turn,
    look,
    readControl: async () => {
      const computer = await ctx.deps.prisma.computer.findUnique({
        where: { id: ctx.computer.stored.id },
        select: {
          controlHolder: true,
          controlLeaseId: true,
          controlBotId: true,
          controlFence: true,
        },
      });
      if (!computer) return null;
      return {
        held:
          computer.controlHolder === "user" &&
          Boolean(computer.controlLeaseId) &&
          computer.controlBotId === ctx.bot.id,
        fence: computer.controlFence,
      };
    },
    sleep: (ms) => sleep(ms, undefined, { signal }),
  });
}

/**
 * Count the call's approved payment against the user's spending limit, just before its press.
 * Returns why it may not go ahead: over the limit, or the limit could not be checked.
 */
async function countPayment(ctx: RunContext, call: ToolCall): Promise<string | undefined> {
  if (!call.spend) return undefined;
  try {
    const spender = {
      userId: ctx.run.userId,
      spaceId: ctx.run.spaceId,
      botId: ctx.bot.id,
      threadId: ctx.thread.id,
    };
    const refused = await recordPagePayment(ctx.deps.prisma, spender, call.spend, call.effectKey);
    if (refused) await auditToolCall(ctx, call.name, "denied", { reason: "spending_limit" });
    return refused;
  } catch (error) {
    ctx.context.signal.throwIfAborted();
    getLogger().warn("spending limit could not be checked", {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return "The user's spending limit couldn't be checked, so nothing was paid. Try again.";
  }
}

/** Stop counting the call's payment: its press clearly never happened. */
function releaseUnpressedPayment(ctx: RunContext, call: ToolCall): Promise<void> {
  return call.spend
    ? releasePayment(ctx.deps.prisma, call.effectKey).catch((error: unknown) =>
        getLogger().warn("unpaid purchase could not be released", {
          errorName: error instanceof Error ? error.name : typeof error,
        }),
      )
    : Promise.resolve();
}

export async function pageBrowserTool(ctx: RunContext, call: ToolCall) {
  const { deps, run, bot, context } = ctx;
  const { name, args } = call;
  const blocked = await screenBlocked(ctx, name === "browser_snapshot");
  if (blocked) return call.finish({ error: blocked });
  if (name !== "browser_snapshot") ctx.computer.checkpoint.markDirty();
  // Pages can echo a filled login (e.g. a username field), so scrub every page result.
  const redactions = () => [...ctx.secrets];
  const desktopTools =
    ctx.computer.graphicalToolsAllowed && builtinOffered(ctx.tools.disabled, "computer_act");
  // A file the page downloads goes to the bot's own Downloads folder. Its name is redacted like any
  // page text, so one that echoes a secret is listed under another name than it has on disk.
  const downloads = {
    folder: resolveBotWorkspacePath(ctx.computer.mode, bot.id, "Downloads"),
    botPath: (path: string) =>
      displayBotWorkspacePath(ctx.computer.mode, bot.id, "Downloads", path),
  };
  const tool =
    name === "browser_navigate"
      ? browserNavigateFromTool
      : name === "browser_snapshot"
        ? browserSnapshotFromTool
        : name === "browser_run"
          ? browserRunFromTool
          : null;
  // Where the page is, from the browser's own result: page text the run hides is never a URL to match.
  // A refused step reports no address, which leaves the last one the run saw.
  const previous = ctx.state.pageUrlUncertain ? undefined : URL.parse(ctx.state.pageUrl ?? "");
  const raw = ctx.providers.browser;
  const seen = <T extends { url?: string; ok?: boolean; uncertain?: boolean; error?: string }>(
    result: T,
  ) => {
    // A failed or unsure step may have moved the page, and reports the page it asked for, not the
    // one the browser shows; only a step that went through says where the page now is.
    const unsure = result.ok === false || result.uncertain === true || !!result.error;
    if (result.url) ctx.state.pageUrl = result.url;
    if (unsure) ctx.state.pageUrlUncertain = true;
    else if (result.url) ctx.state.pageUrlUncertain = false;
    return result;
  };
  const pageUrlTrackingBrowser: BrowserProvider = {
    describe: () => raw.describe(),
    navigate: async (...args) => seen(await raw.navigate(...args)),
    snapshot: async (...args) => seen(await raw.snapshot(...args)),
    act: async (...args) => seen(await raw.act(...args)),
    ...(raw.run && { run: async (...args) => seen(await raw.run!(...args)) }),
    ...(raw.purchaseCheck && { purchaseCheck: (...args) => raw.purchaseCheck!(...args) }),
  };
  return computerScreenToolResult(async () => {
    const computerRef = await ctx.computer.get("tool", name);
    await reconcileBotBrowserSync(ctx, computerRef);
    // A call that presses an approved purchase spends it: a card it types leaves no pass for the next one.
    const paying = purchaseApprovalOf(args.purchaseApproval);
    // The sites of the saved logins this call fills, and the one each was sent for.
    const loginFills: { origin: string; sites: string[]; index: number }[] = [];
    const result = tool
      ? redactBrowserResult(
          await tool(pageUrlTrackingBrowser, computerRef, context, args, {
            desktopTools,
            downloads,
          }),
          redactions(),
        )
      : await browserActFromTool(pageUrlTrackingBrowser, computerRef, context, args, {
          desktopTools,
          downloads,
          redactions,
          approvedPurchase: paying,
          countPurchase: () => countPayment(ctx, call),
          releasePurchase: () => releaseUnpressedPayment(ctx, call),
          // Team bots may send only their own folder or shared/ off the computer; a
          // private computer's helper already confines uploads to its home folder.
          uploadRoots:
            ctx.computer.mode === "team"
              ? [teamBotWorkspaceDirectory(bot.id), "shared"]
              : undefined,
          resolveUploadPath: (path) =>
            ctx.computer.mode === "team"
              ? resolveBotUploadPath(ctx.computer.mode, bot.id, path)
              : path,
          resolveSecretFill: async (step, index) => {
            const resolved = await resolveLoginFill({
              prisma: deps.prisma,
              secretStore: deps.secretStore,
              scope: run,
              runId: run.id,
              name: step.secret,
              field: step.field,
              approval: vaultLoginUseOf(args.loginApproval),
              pageUrl: ctx.state.pageUrl,
              external: providerFillFor(ctx, call),
            });
            if ("error" in resolved) return resolved;
            addRunSecrets(ctx, resolved.redactions);
            loginFills.push({ ...resolved, index });
            const { used } = resolved;
            return {
              text: resolved.text,
              origin: resolved.origin,
              hidden: resolved.hidden,
              ...(used && { typed: () => recordVaultUse(ctx, name, used, resolved.origin) }),
            };
          },
          resolveCardFill: async (step) => {
            if ("card" in step) {
              // Only the card and checkout the person approved for this call.
              const approvedCard = vaultCardUseOf(args.cardApproval);
              if (approvedCard?.card !== step.card || approvedCard.site !== step.site)
                return { error: "The user has not approved typing this card here." };
              const resolved = await resolveVaultCardFill({
                prisma: deps.prisma,
                secretStore: deps.secretStore,
                scope: run,
                name: step.card,
                field: step.field,
                site: step.site,
                savedAt: approvedCard.savedAt,
              });
              if ("error" in resolved) return resolved;
              addRunSecrets(ctx, resolved.redactions);
              // No pass for the pay click: approving the card named no amount, so the click
              // that places the order still asks, showing what the page charges.
              return {
                text: resolved.text,
                origin: resolved.origin,
                typed: () => recordVaultUse(ctx, name, resolved.used, resolved.origin),
              };
            }
            const paymentWallet = deps.paymentWallet;
            if (!paymentWallet) return { error: "Card fills are unavailable here." };
            const resolved = await resolvePurchaseCardFill(
              {
                prisma: deps.prisma,
                secretStore: deps.secretStore,
                jobs: deps.jobs,
                paymentWallet,
              },
              run,
              step.purchase,
              step.field,
            );
            if ("error" in resolved) return resolved;
            addRunSecrets(ctx, resolved.redactions);
            if (!paying) ctx.state.walletHosts.add(new URL(resolved.origin).host);
            return { text: resolved.text, origin: resolved.origin };
          },
          resolveCodeFill: async (step, index) => {
            if (step.secret) {
              const resolved = await resolveLoginFill({
                prisma: deps.prisma,
                secretStore: deps.secretStore,
                scope: run,
                runId: run.id,
                name: step.secret,
                field: LOGIN_CODE_FIELD,
                code: true,
                approval: vaultLoginUseOf(args.loginApproval),
                pageUrl: ctx.state.pageUrl,
                externalCode: providerCodeFor(ctx, call),
              });
              if ("error" in resolved) return resolved;
              if (!resolved.used || !resolved.login)
                return {
                  error:
                    "This login has no authenticator key. Use request_secret with oneTimeCode.",
                };
              addRunSecrets(ctx, resolved.redactions);
              loginFills.push({ ...resolved, index });
              const { used, codeEnds } = resolved;
              // Counted and taken just before the page is asked, as one step.
              const code = loginCodeClaim({
                prisma: deps.prisma,
                secretStore: deps.secretStore,
                scope: run,
                runId: run.id,
                login: resolved.login,
                origin: resolved.origin,
                code: resolved.text,
              });
              return {
                text: resolved.text,
                origin: resolved.origin,
                // The rest of the call was resolved since the code was made. One the
                // authenticator has moved on from is neither typed nor counted.
                claim: async () =>
                  codeEnds !== undefined && Date.now() >= codeEnds
                    ? LOGIN_CODE_CHANGED
                    : code.claim(),
                restore: code.restore,
                typed: () => recordVaultUse(ctx, name, used, resolved.origin),
              };
            }
            const resolved = await resolveCodeFill({
              prisma: deps.prisma,
              secretStore: deps.secretStore,
              scope: run,
              runId: run.id,
            });
            if ("error" in resolved) return resolved;
            addRunSecrets(ctx, resolved.redactions);
            const { text, origin, claim, restore } = resolved;
            // A code the person entered for this run was never in the vault: no item, no use.
            return { text, origin, claim, restore };
          },
          resolvePayTokenFill: async (step) => {
            const paymentWallet = deps.paymentWallet;
            if (!paymentWallet) return { error: "Pay tokens are unavailable here." };
            const resolved = await resolvePurchasePayTokenFill(
              {
                prisma: deps.prisma,
                secretStore: deps.secretStore,
                jobs: deps.jobs,
                paymentWallet,
              },
              run,
              step.purchase,
            );
            if ("error" in resolved) return resolved;
            addRunSecrets(ctx, resolved.redactions);
            const { text, origin, merchantAccountId } = resolved;
            if (!paying) ctx.state.walletHosts.add(new URL(origin).host);
            return { text, origin, merchantAccountId };
          },
        });
    // The run saw the page on one of a login's sites, but it had moved to another: now that the run
    // knows where it is, the same call fills there.
    // Only when that fill itself was refused, surely and with no word of its own from the page.
    const current = URL.parse(ctx.state.pageUrl ?? "");
    const now = current?.origin ?? "";
    const stopped = result as {
      ok?: unknown;
      uncertain?: unknown;
      completed?: unknown;
      note?: unknown;
    };
    if (
      stopped?.ok === false &&
      stopped.uncertain === false &&
      stopped.note === undefined &&
      loginFills.some(
        (fill) =>
          fill.index === stopped.completed && fill.origin !== now && fill.sites.includes(now),
      )
    )
      Object.assign(result as object, {
        note: "The page moved to another of this login's sites. Call browser_act again to fill it there.",
      });
    // A snapshot saves the PDF its tab shows, which is a new file on the computer.
    if ((result as { downloads?: unknown } | null)?.downloads) ctx.computer.checkpoint.markDirty();
    ctx.state.screen.unchangedVisualStreak = unchangedVisualStreakAfterPageBrowser(
      ctx.state.screen.unchangedVisualStreak,
      name,
      result,
    );
    // A snapshot that returned the page is the fresh look a person's use asked for.
    if (name === "browser_snapshot" && !(result as { error?: unknown } | null)?.error) {
      ctx.state.screen.turn.mustLook = false;
    }
    if (
      now !== previous?.origin &&
      current?.protocol === "https:" &&
      !ctx.state.pageUrlUncertain &&
      result &&
      typeof result === "object" &&
      "url" in result &&
      ctx.tools.builtins?.some((tool) => tool.name === "list_secrets")
    ) {
      const logins = await bestEffort(
        "look up saved site logins",
        findSiteLogins(deps.prisma, run, now),
      );
      if (logins?.length)
        return browserResultForModel({
          ...result,
          savedLogins: logins.map((login) => redactSecrets(login.name, ctx.secrets)),
        });
    }
    return browserResultForModel(result);
  }, call.finish);
}

function reconcileBotBrowserSync(ctx: RunContext, computer: ComputerRef): Promise<unknown> {
  return hydrateSyncedBrowserSession(
    {
      browserSyncEnabled: ctx.deps.browserSyncEnabled,
      prisma: ctx.deps.prisma,
      secrets: ctx.deps.secretStore,
      sandbox: ctx.deps.sandbox,
    },
    computer,
    ctx.context,
    { botId: ctx.bot.id },
  );
}

/** Capture only the screen assigned to this run, subject to its screen turn. */
export async function captureBotScreen(
  ctx: RunContext,
  toolName: string,
): Promise<ComputerObservation | { error: string }> {
  const blocked = await screenBlocked(ctx, true);
  if (blocked) return { error: blocked };
  return withComputerScreenAvailability(async () => {
    const computer = await ctx.computer.get("tool", toolName);
    await reconcileBotBrowserSync(ctx, computer);
    ctx.context.signal.throwIfAborted();
    return ctx.deps.sandbox.observe(computer, ctx.context);
  });
}

const MIN_SHELL_TIMEOUT_SECONDS = 5;
const MAX_SHELL_TIMEOUT_SECONDS = 600;
const BACKGROUND_LAUNCHER_TIMEOUT_MS = 15_000;

// Opens the same run-scoped marker as BACKGROUND_WORK_LAUNCH on fd 9 before detaching, so the
// detached job inherits it and stays tied to its run: the idle probe sees it, and
// CANCEL_COMPUTER_RUN_WORK finds and kills it by that marker when the run is cancelled.
// $1 command, $2 log, $3 computer id, $4 run id, $5 launch id.
const DETACHED_BACKGROUND_LAUNCH = [
  'marker="/tmp/rakazo-background-$3-$4-$5"',
  'log="$2"',
  "set -o noclobber",
  'exec 9>"$marker" || exit 1',
  "set +o noclobber",
  "if command -v setsid >/dev/null 2>&1; then",
  '  setsid bash -lc "$1" </dev/null >"$log" 2>&1 &',
  "else",
  '  nohup bash -lc "$1" </dev/null >"$log" 2>&1 &',
  "fi",
  "echo $!",
].join("\n");

function resolveShellTimeoutMs(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") {
    return sandboxCommandTimeoutMs();
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return sandboxCommandTimeoutMs();
  const clamped = Math.min(
    MAX_SHELL_TIMEOUT_SECONDS,
    Math.max(MIN_SHELL_TIMEOUT_SECONDS, Math.trunc(parsed)),
  );
  return clamped * 1000;
}

/** Tools that drive the bot's computer: screen, page browser and shell. */
export const computerTools: ToolHandlers = {
  async computer_observe(ctx, call) {
    const observation = await captureBotScreen(ctx, call.name);
    return "error" in observation ? observation : formatObservation(ctx, observation);
  },
  async computer_act(ctx, call) {
    const { deps, context } = ctx;
    const { name, args } = call;
    const blocked = await screenBlocked(ctx);
    if (blocked) return { error: blocked };
    const actions = parseComputerActions(args.actions);
    const visualActionKey = computerVisualActionKey(actions);
    if (unchangedVisualActionBlocked(ctx.state.screen.unchangedVisualStreak, actions)) {
      return call.finish(unchangedVisualLoopToolResult(ctx.state.screen.unchangedVisualStreak));
    }
    ctx.computer.checkpoint.markDirty();
    return computerScreenToolResult(async () => {
      const computer = await ctx.computer.get("tool", name);
      await reconcileBotBrowserSync(ctx, computer);
      // Counted just before the press; a desktop press is never known not to have happened.
      const refused = await countPayment(ctx, call);
      if (refused) return { error: refused };
      const result = await deps.sandbox.act(
        computer,
        {
          actions,
          observe: args.observe !== false,
          settleMs: settleMsArg(args.settle_ms),
        },
        context,
      );
      return result.observation
        ? formatObservation(
            ctx,
            result.observation,
            `completed ${result.completed} computer action${result.completed === 1 ? "" : "s"}`,
            visualActionKey,
          )
        : { ok: true, completed: result.completed };
    }, call.finish);
  },
  async shell(ctx, call) {
    const { deps, run, runId, bot, context } = ctx;
    const { name, args, executionId, observer } = call;
    const command = shellCommandArg(args) ?? "";
    const background = args.background === true;
    const timeoutMs = resolveShellTimeoutMs(args.timeout_seconds);
    const refusal = protectedComputerLifecycleRefusal(command);
    if (desktopGuardApplies(ctx.computer) && refusal) {
      return call.finish({ error: desktopGuardRefusalMessage() });
    }
    const cwd = resolveBotWorkspaceCwd(
      ctx.computer.mode,
      bot.id,
      args.cwd ? String(args.cwd) : undefined,
    );
    // Loaded per command so a command variable added, replaced, or removed mid-run
    // applies to the next command. Registered for redaction before anything runs.
    const commandEnvironment = await shellCommandEnvironment({
      prisma: deps.prisma,
      secretStore: deps.secretStore,
      scope: run,
      registerRedactions: (values) => addRunSecrets(ctx, values),
      // The run hid the values it loaded at its start, which refused to start without them.
      keyOutage: "unset",
    });
    ctx.computer.checkpoint.markDirty();
    const commandEvent = {
      executionId,
      kind: "shell" as const,
      command: redactSecrets(command, ctx.secrets),
      cwd: redactSecrets(cwd ?? ".", ctx.secrets),
    };
    await appendComputerCommand(ctx, {
      ...commandEvent,
      status: "running",
      exitCode: null,
      output: "",
    });
    let latestOutput = "";
    let lastPublishedAt = 0;
    let publishTimer: ReturnType<typeof setTimeout> | undefined;
    const clearPublishTimer = () => {
      if (publishTimer) clearTimeout(publishTimer);
      publishTimer = undefined;
    };
    // A stale debounced "running" must not land after the terminal event.
    const recordFailure = async (error: unknown) => {
      clearPublishTimer();
      await appendComputerCommand(ctx, {
        ...commandEvent,
        status: "done",
        exitCode: 1,
        output: redactSecrets(
          error instanceof Error ? error.message : "command failed",
          ctx.secrets,
        ).slice(-COMPUTER_COMMAND_OUTPUT_MAX_CHARS),
      });
    };
    try {
      const publishRunning = (output: string, immediate = false) => {
        latestOutput = output.slice(-COMPUTER_COMMAND_OUTPUT_MAX_CHARS);
        const send = () => {
          clearPublishTimer();
          lastPublishedAt = Date.now();
          void appendComputerCommand(ctx, {
            ...commandEvent,
            status: "running",
            exitCode: null,
            output: latestOutput,
          });
        };
        if (immediate || Date.now() - lastPublishedAt >= 400) {
          send();
          return;
        }
        if (!publishTimer) publishTimer = setTimeout(send, 400);
      };
      const commandOutput = (
        snapshot: { stdout: string; stderr: string },
        withholdPartial: boolean,
      ) => {
        const safe = redactShellStreams(snapshot, ctx.secrets, { withholdPartial });
        return `${safe.stdout}${safe.stderr}`;
      };
      const computer = await ctx.computer.get("tool", name);
      const shellEnvironment =
        ctx.computer.hostEnvironment ??
        (sandboxKindCapabilities(computer.kind).nativeShell
          ? await deps.sandbox.environment?.(computer, context)
          : undefined);
      // Only a Linux shell goes through the credential proxy, never a person's own desktop.
      // A command that skipped approval must not start a program the repository's config names.
      const env =
        classifyShellCommand(command).tier === "safe"
          ? { ...commandEnvironment.env, ...READ_ONLY_GIT_ENVIRONMENT }
          : commandEnvironment.env;
      const proxied: Awaited<ReturnType<typeof credentialProxyEnvironment>> = shellEnvironment
        ? { env }
        : await credentialProxyEnvironment(ctx, computer, env, commandEnvironment.unsetEnv);
      // The computer is sent the command with its variables here, so each is a use from then on,
      // recorded once the command answers, fails or runs on. One stopped before this got none.
      const shellCommand =
        proxied.prelude === undefined ? command : `${proxied.prelude}\n${command}`;
      if (background) {
        if (shellEnvironment?.platform === "win32") {
          clearPublishTimer();
          await appendComputerCommand(ctx, {
            ...commandEvent,
            status: "done",
            exitCode: 1,
            output: "background: true is only supported on POSIX shells.",
          });
          return call.finish({
            error: "background: true is only supported on POSIX shells.",
          });
        }
        const logPath = `/tmp/rakazo-bg-${Date.now()}-${randomUUID().slice(0, 8)}.log`;
        const launched = await observeShellCommand(
          deps.sandbox.execute(
            computer,
            {
              argv: [
                "bash",
                "-c",
                DETACHED_BACKGROUND_LAUNCH,
                "rakazo-background-launch",
                shellCommand,
                logPath,
                // Marker id must match sleepComputerIfIdle's probe (DB id), not ComputerRef.id.
                // Scope the detached job to this run for cancel teardown.
                ctx.computer.stored.id,
                runId,
                randomUUID(),
              ],
              cwd,
              env: Object.keys(proxied.env).length > 0 ? proxied.env : undefined,
              unsetEnv: commandEnvironment.unsetEnv,
              timeoutMs: BACKGROUND_LAUNCHER_TIMEOUT_MS,
            },
            context,
          ),
          { secrets: ctx.secrets },
        ).finally(async () => {
          for (const item of commandEnvironment.used) await recordVaultUse(ctx, name, item);
        });
        clearPublishTimer();
        const launchedResult = launched.result;
        const pid = Number(launchedResult.stdout.trim().split(/\s+/).at(-1));
        if (launchedResult.code !== 0 || !Number.isSafeInteger(pid) || pid <= 0) {
          await appendComputerCommand(ctx, {
            ...commandEvent,
            status: "done",
            exitCode: launchedResult.code ?? 1,
            output: commandOutput(launchedResult, false).slice(-COMPUTER_COMMAND_OUTPUT_MAX_CHARS),
          });
          return call.finish({
            ...launchedResult,
            error: "Failed to launch detached background command",
          });
        }
        await appendComputerCommand(ctx, {
          ...commandEvent,
          status: "done",
          exitCode: 0,
          output: `background pid=${pid} log=${logPath}`,
        });
        const notice = [
          `Background process started (pid ${pid}, log ${logPath}). Check with \`kill -0 ${pid}\` and \`tail -n 40 ${logPath}\`.`,
          proxied.notice,
        ]
          .filter(Boolean)
          .join(" ");
        return call.finish({
          pid,
          logPath,
          running: true,
          notice,
        });
      }
      const observed = await observeShellCommand(
        deps.sandbox.execute(
          computer,
          {
            argv: shellEnvironment
              ? nativeShellCommandArgv(command, shellEnvironment)
              : [
                  "bash",
                  "-c",
                  BACKGROUND_WORK_LAUNCH,
                  "rakazo-background-launch",
                  // Marker id must match sleepComputerIfIdle's probe (DB id), not ComputerRef.id
                  // (providerRef via toComputerRef). Scope launches to this run for cancel teardown.
                  ctx.computer.stored.id,
                  runId,
                  randomUUID(),
                  // The login shell runs the proxy's prelude after its startup files.
                  shellCommand,
                ],
            cwd,
            env: Object.keys(proxied.env).length > 0 ? proxied.env : undefined,
            unsetEnv: commandEnvironment.unsetEnv,
            timeoutMs,
          },
          context,
        ),
        {
          secrets: ctx.secrets,
          onOutput: (snapshot) => {
            const output = commandOutput(snapshot, true);
            if (output) publishRunning(output);
          },
        },
      ).finally(async () => {
        for (const item of commandEnvironment.used) await recordVaultUse(ctx, name, item);
      });
      if (observed.completion) {
        const completion = observed.completion.then(
          async (final) => {
            clearPublishTimer();
            await appendComputerCommand(ctx, {
              ...commandEvent,
              status: "done",
              exitCode: final.code,
              output: commandOutput(final, false).slice(-COMPUTER_COMMAND_OUTPUT_MAX_CHARS),
            });
            return final;
          },
          async (error: unknown) => {
            await recordFailure(error);
            throw error;
          },
        );
        // The failure is recorded above and reaches the observer through `completion`; this
        // only keeps an unobserved rejection from being reported as unhandled.
        void bestEffort("background shell command", completion);
        publishRunning(commandOutput(observed.result, true), true);
        const returned = await call.finish({
          stdout: observed.result.stdout,
          stderr: observed.result.stderr,
          code: null,
          running: true,
          notice: [SHELL_STILL_RUNNING_NOTICE, proxied.notice].filter(Boolean).join(" "),
        });
        if (isRunningShellCommand(returned)) observer?.onShellStillRunning?.(completion);
        return returned;
      }
      clearPublishTimer();
      const redacted = observed.result;
      await appendComputerCommand(ctx, {
        ...commandEvent,
        status: "done",
        exitCode: redacted.code,
        output: commandOutput(redacted, false).slice(-COMPUTER_COMMAND_OUTPUT_MAX_CHARS),
      });
      const screenTool =
        redacted.code && NO_DISPLAY_OUTPUT.test(`${redacted.stderr}\n${redacted.stdout}`)
          ? screenOpeningTool(ctx.tools.offered)
          : undefined;
      const notice = [screenTool && shellNoDisplayNotice(screenTool), proxied.notice]
        .filter(Boolean)
        .join(" ");
      return call.finish(notice ? { ...redacted, notice } : redacted);
    } catch (error) {
      await recordFailure(error);
      if (error instanceof SandboxCwdMissingError) {
        const home =
          ctx.computer.mode === "team"
            ? path.posix.join(error.workspace, teamBotWorkspaceDirectory(bot.id))
            : error.workspace;
        const requested = redactSecrets(String(args.cwd ?? "."), ctx.secrets);
        return call.finish({ error: shellCwdMissingError(requested, home) });
      }
      throw error;
    }
  },
  async open_path(ctx, call) {
    const { deps, bot, context } = ctx;
    const { name, args } = call;
    const blocked = await screenBlocked(ctx);
    if (blocked) return call.finish({ error: blocked });
    const requestedPath = String(args.path ?? "");
    ctx.computer.checkpoint.markDirty();
    return computerScreenToolResult(async () => {
      try {
        const computer = await ctx.computer.get("tool", name);
        await reconcileBotBrowserSync(ctx, computer);
        const result = await deps.sandbox.act(
          computer,
          {
            actions: [
              {
                kind: "open",
                path: /^https?:\/\//i.test(requestedPath)
                  ? requestedPath
                  : resolveBotWorkspacePath(ctx.computer.mode, bot.id, requestedPath),
              },
            ],
            observe: true,
            settleMs: 600,
          },
          context,
        );
        await recordComputerAction(ctx, call, "open_path", requestedPath);
        return result.observation
          ? formatObservation(ctx, result.observation, `opened ${requestedPath}`)
          : { ok: true };
      } catch (error) {
        await recordComputerAction(ctx, call, "open_path", requestedPath, {
          error: error instanceof Error ? error.message : "could not open path",
        });
        throw error;
      }
    }, call.finish);
  },
  async launch_app(ctx, call) {
    const { deps, context } = ctx;
    const { name, args } = call;
    const blocked = await screenBlocked(ctx);
    if (blocked) return call.finish({ error: blocked });
    const application = String(args.application ?? "");
    ctx.computer.checkpoint.markDirty();
    return computerScreenToolResult(async () => {
      try {
        const computer = await ctx.computer.get("tool", name);
        await reconcileBotBrowserSync(ctx, computer);
        const result = await deps.sandbox.act(
          computer,
          {
            actions: [
              {
                kind: "focus",
                application,
                uri: args.uri ? String(args.uri) : undefined,
              },
            ],
            observe: true,
            settleMs: 600,
          },
          context,
        );
        await recordComputerAction(ctx, call, "launch_app", application);
        return result.observation
          ? formatObservation(ctx, result.observation, `launched ${application}`)
          : { ok: true };
      } catch (error) {
        await recordComputerAction(ctx, call, "launch_app", application, {
          error: error instanceof Error ? error.message : "could not launch app",
        });
        throw error;
      }
    }, call.finish);
  },
};

/** What X clients and the browsers' own launchers print when they find no display to use. */
const NO_DISPLAY_OUTPUT =
  /\b(?:can'?t|cannot|could not|unable to) (?:open|connect to) (?:the )?(?:X )?display\b|\bmissing X server\b|\bno \$DISPLAY\b/i;
