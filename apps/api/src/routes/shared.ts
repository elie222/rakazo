import { ORPCError } from "@orpc/server";
import type { SavedDeploymentModel } from "@rakazo/adapters";
import {
  adminDeploymentModel,
  deploymentModelRole,
  findConnectedModelCredential,
  hasHostedModelCredits,
  hostCredentialSource,
  mcpStdioAvailable,
  resolveMemberMainModel,
  sandboxKindCapabilities,
  selectConfiguredModel,
} from "@rakazo/adapters";
import type { AccountChatPreferencesPatch, Actor, Me, SettingsScope } from "@rakazo/contracts";
import {
  AccountChatPreferencesSchema,
  attachmentMaxBytes,
  attachmentMaxCount,
  canonicalPiProviderId,
  LAB_FEATURES,
  modelCreditsUsd,
  resolveBotAvatarSet,
  resolveLabs,
} from "@rakazo/contracts";
import { abortableDelay, HIDDEN_PRODUCT_CHANGELOG_IDS } from "@rakazo/core";
import type { ThreadEvents } from "@rakazo/db";
import { chatPreferencesSelect } from "@rakazo/db";
import { adminSelect, hasServerAdmin, isVerifiedAdmin, serverAdminSetup } from "../auth/admins.js";
import { effectiveSandboxProvider } from "../computers/computer-provider-config.js";
import type { RouterDeps } from "../router.js";

export { createAdapterContext as computerContext } from "@rakazo/adapter-kit";

function hostCredentials(active: boolean, provider: string) {
  return active
    ? { hostCredentialProvider: provider, hostCredentialSource: hostCredentialSource(provider) }
    : { hostCredentialProvider: null, hostCredentialSource: null };
}

/** The user columns a preferences save writes, leaving omitted fields alone. */
export function accountPreferenceUpdateData(input: {
  locale?: string;
  modelResponseTimeoutMinutes?: number | null;
  botAvatarSet?: string;
  chatPreferences?: AccountChatPreferencesPatch;
}) {
  return {
    ...(input.locale === undefined ? {} : { locale: input.locale }),
    ...(input.modelResponseTimeoutMinutes === undefined
      ? {}
      : { modelResponseTimeoutMinutes: input.modelResponseTimeoutMinutes }),
    ...(input.botAvatarSet === undefined ? {} : { botAvatarSet: input.botAvatarSet }),
    ...input.chatPreferences,
  };
}

export async function meDto(deps: RouterDeps, actor: Actor): Promise<Me> {
  const admins = deps.env.adminEmails ?? [];
  const [user, setup, configured, meetingsEnabled] = await Promise.all([
    deps.prisma.user.findUniqueOrThrow({
      where: { id: actor.userId },
      select: {
        ...adminSelect,
        name: true,
        timezone: true,
        locale: true,
        modelResponseTimeoutMinutes: true,
        botAvatarSet: true,
        ...chatPreferencesSelect,
        shortReplies: true,
        notificationSounds: true,
        openLinksWithoutPrompt: true,
        unifiedInbox: true,
        labs: true,
        createdAt: true,
        dismissedChangelogIds: true,
        signupSurvey: { select: { userId: true } },
      },
    }),
    modelSetup(deps, actor),
    hasServerAdmin(deps.prisma, admins),
    deps.meetings?.visible(actor),
  ]);
  const admin = isVerifiedAdmin(admins, user);
  // Where the deployment runs computers once an admin's choice in Settings applies.
  const sandboxProvider = effectiveSandboxProvider(setup.settings, deps.env.sandboxProvider);
  const deploymentLabs = deps.env.deploymentLabs ?? [];
  const labs = resolveLabs(user.labs, deploymentLabs);
  return {
    labs,
    labsAvailable: LAB_FEATURES.filter((feature) => !deploymentLabs.includes(feature)),
    ticketBoardEnabled: false,
    meetingsEnabled,
    inboundOrigin: deps.env.publishedInboundOrigin,
    phoneCallsEnabled: deps.env.phoneCallsEnabled === true,
    navLinks: deps.env.navLinks ?? [],
    maxUploadSizeBytes: attachmentMaxBytes(deps.env),
    maxAttachmentsPerMessage: attachmentMaxCount(deps.env),
    userId: actor.userId,
    email: user.email,
    name: user.name,
    spaceId: actor.spaceId,
    isDeploymentOwner: false,
    isAdmin: admin,
    serverAdminSetup: deps.billing ? undefined : serverAdminSetup(user, admins, configured),
    needsModel: setup.needsModel,
    starterCredits: setup.starterCredits,
    defaultProvider: canonicalPiProviderId(setup.model?.provider ?? deps.env.defaultProvider),
    defaultModel: setup.model?.modelId ?? deps.env.defaultModel,
    defaultCredentialId: setup.main?.credential?.id ?? null,
    // Set only while the active default is the deployment's own, running on host credentials.
    ...hostCredentials(
      !setup.main &&
        !adminDeploymentModel(setup.settings) &&
        !setup.settings?.defaultModelProvider &&
        Boolean(deps.env.deploymentModelHostCredentials),
      deps.env.defaultProvider,
    ),
    computerHost: computerHostFor(setup.settings?.computerHost, sandboxProvider),
    canChooseHostComputer:
      Boolean(deps.env.desktopHostChoiceEnabled) &&
      sandboxKindCapabilities(sandboxProvider).offersHostComputer === true,
    // The deployment's provider: an account's own choice covers only its Team Computers.
    sandboxProvider,
    computerSettingsEnabled: Boolean(deps.env.computerSettingsEnabled),
    // A shared bot waits for an admin, so a server without admins takes none.
    templateSharingEnabled: configured,
    mcpStdioEnabled:
      admin &&
      mcpStdioAvailable({
        stdioEnabled: deps.env.mcpStdioEnabled,
        allowedCommands: deps.env.mcpStdioAllowedCommands,
      }),
    avatarStyle: "organic",
    botAvatarSet: resolveBotAvatarSet(user.botAvatarSet),
    chatPreferences: AccountChatPreferencesSchema.parse(user),
    timezone: user.timezone ?? null,
    locale: user.locale ?? null,
    modelResponseTimeoutMinutes: user.modelResponseTimeoutMinutes ?? null,
    billingEnabled: Boolean(deps.billing),
    // Only billing deployments ask; self-hosted installs never see the survey.
    needsSignupSurvey: Boolean(deps.billing) && !user.signupSurvey,
    onboardingWalkthrough:
      Boolean(deps.billing) &&
      deps.experiments?.variant("onboarding-walkthrough", actor.userId) === "walkthrough",
    paymentWalletProvider: deps.paymentWallet
      ? { id: deps.paymentWallet.describe().id, name: deps.paymentWallet.displayName }
      : null,
    accountCreatedAt: user.createdAt ? user.createdAt.toISOString() : undefined,
    dismissedChangelogIds: [
      ...new Set([...(user.dismissedChangelogIds ?? []), ...HIDDEN_PRODUCT_CHANGELOG_IDS]),
    ],
  };
}

function computerHostFor(
  stored: string | null | undefined,
  sandboxProvider: string,
): "docker" | "this-mac" | null {
  if (sandboxProvider === "desktop") return "this-mac";
  if (!sandboxKindCapabilities(sandboxProvider).offersHostComputer) return null;
  if (stored === "this-mac" || stored === "docker") return stored;
  return null;
}

async function readDeploymentBilling(deps: RouterDeps, actor: Actor) {
  if (deps.billing?.modelFundingAccess) {
    const access = await deps.billing.modelFundingAccess(actor);
    return {
      starterCredits: Boolean(access?.starterCredits),
      creditsAvailable: Boolean(access?.creditsAvailable),
      creditPurchasesEnabled: Boolean(access?.creditPurchasesEnabled),
    };
  }
  if (deps.billing) {
    const funding = await deps.billing.status(actor);
    return {
      starterCredits: false,
      creditsAvailable: modelCreditsUsd(funding) !== null,
      creditPurchasesEnabled: Boolean(funding?.creditPurchasesEnabled),
    };
  }
  return { starterCredits: false, creditsAvailable: false, creditPurchasesEnabled: false };
}

function buildDeploymentModelAccess(
  deps: RouterDeps,
  settings: SavedDeploymentModel | null,
  billing: { starterCredits: boolean; creditsAvailable: boolean; creditPurchasesEnabled: boolean },
) {
  return {
    starterCredits: billing.starterCredits,
    creditsAvailable: billing.creditsAvailable,
    hasDeployment:
      (Boolean(deps.env.deploymentModelConfigured) || Boolean(adminDeploymentModel(settings))) &&
      (!billing.creditPurchasesEnabled || billing.creditsAvailable),
  };
}

/** Whether this member can use the deployment's model under the current funding mode. */
export async function deploymentModelAccess(
  deps: RouterDeps,
  actor: Actor,
  settings: SavedDeploymentModel | null,
) {
  return buildDeploymentModelAccess(deps, settings, await readDeploymentBilling(deps, actor));
}

async function modelInputs(deps: RouterDeps, actor: Actor) {
  return Promise.all([
    runnableMemberModel(deps, actor),
    deps.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
  ]);
}

async function runnableMemberModel(deps: RouterDeps, actor: Actor) {
  const member = await resolveMemberMainModel(
    { prisma: deps.prisma, secretStore: deps.secrets },
    actor,
  );
  return member &&
    (member.credential ||
      member.organizationConnectionId ||
      (deps.billing?.modelCreditsEnabled &&
        (await hasHostedModelCredits(deps.prisma, actor, member.provider))))
    ? member
    : null;
}

/** A text send only needs to know whether any model is available. Image admission
 * also needs the actual deployment funding, even with a connected main model. */
export async function sendModelAccess(deps: RouterDeps, actor: Actor, confirmingImages: boolean) {
  if (confirmingImages) return modelSetup(deps, actor);
  const ready = { needsModel: false, hasDeployment: false, creditsAvailable: false };
  if (deps.env.agentRuntime === "scripted") return ready;
  // Admission only asks whether *any* model is available. Without a billing gate,
  // the configured deployment is sufficient. The worker still resolves the actual
  // model (including personal and organization overrides) for this turn.
  if (deps.env.deploymentModelConfigured && !deps.billing) return { ...ready, hasDeployment: true };
  const [main, settings] = await modelInputs(deps, actor);
  if (main) return ready;
  const access = await deploymentModelAccess(deps, actor, settings);
  return { ...access, needsModel: !access.hasDeployment };
}

/** The main model chat runs: the member's while it can run, else the deployment's. */
export async function modelSetup(deps: RouterDeps, actor: Actor) {
  const [[main, settings], billing] = await Promise.all([
    modelInputs(deps, actor),
    readDeploymentBilling(deps, actor),
  ]);
  const { starterCredits, ...access } = buildDeploymentModelAccess(deps, settings, billing);
  return {
    starterCredits: !main && access.hasDeployment && starterCredits,
    main,
    model:
      main ??
      deploymentModelRole("main", {
        settings,
        deployment: { provider: deps.env.defaultProvider, model: deps.env.defaultModel },
        unspentCreditGrant: starterCredits,
      }).primary,
    settings,
    ...access,
    needsModel: deps.env.agentRuntime !== "scripted" && !main && !access.hasDeployment,
  };
}

/** Whether every bot runs its own model on one of the member's connections, as a run selects it. */
export async function botsRunOwnModels(deps: RouterDeps, actor: Actor, botIds: string[]) {
  const bots = await deps.prisma.bot.findMany({
    where: { id: { in: botIds }, spaceId: actor.spaceId },
    select: { modelProvider: true, modelId: true, modelCredentialId: true, thinkingLevel: true },
  });
  const choices = new Map(
    bots.map((bot) => [
      JSON.stringify([bot.modelProvider, bot.modelId, bot.modelCredentialId]),
      bot,
    ]),
  );
  const reads = new Map<string, Promise<unknown>>();
  const credentials = await Promise.all(
    [...choices.values()].map(async (bot) => {
      const overrideCredential = bot.modelProvider
        ? await findConnectedModelCredential(
            deps.prisma,
            deps.secrets,
            actor,
            bot.modelProvider,
            bot.modelId,
            { preferredCredentialId: bot.modelCredentialId, reads },
          )
        : null;
      return selectConfiguredModel({ override: bot, overrideCredential, main: null, defaults: {} })
        .credential;
    }),
  );
  return credentials.every(Boolean);
}

export const THREAD_MESSAGE_PAGE_SIZE = 100;
/** Smaller first page so opening a chat ships only the latest turns; scrolling loads 100-row pages. */
export const THREAD_INITIAL_PAGE_SIZE = 40;

/** Silence longer than this on a thread stream is indistinguishable from a dead socket. */
export const HEARTBEAT_MS = 20_000;

/** A thread stream re-checks its session at least this often while it delivers. */
export const SESSION_RECHECK_MS = 10_000;

export const HEARTBEAT = Symbol("heartbeat");

/**
 * Yields each event from `follow`, or HEARTBEAT after HEARTBEAT_MS of silence: a half-open stream
 * looks identical to an idle one, and clients treat any frame as liveness. Auth ran once when the
 * stream opened, so before yielding anything this re-checks the session if SESSION_RECHECK_MS has
 * passed; a signed-out or revoked session ends the stream with UNAUTHORIZED.
 *
 * `forward` returns false for an event the client must not see. That event still re-checks the
 * session, but it is not a frame, so it does not restart the silence window. The window runs from
 * the pull after the previous frame. Time spent in `forward` counts against what is left; past the
 * deadline, this pull yields a heartbeat before another event is read.
 */
export async function* withHeartbeats<T>(
  context: { signal?: AbortSignal; stillAuthorized?: () => Promise<boolean> },
  follow: (signal: AbortSignal) => AsyncGenerator<T>,
  forward?: (item: T) => boolean | Promise<boolean>,
): AsyncGenerator<T | typeof HEARTBEAT> {
  const controller = new AbortController();
  const source = follow(
    context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal,
  );
  let pending: Promise<IteratorResult<T>> | undefined;
  let ready = false;
  let wake: (() => void) | undefined;
  function markReady() {
    ready = true;
    wake?.();
  }
  let authorizedAt = Date.now();
  // Unset once a frame is yielded, so the next wait measures a full HEARTBEAT_MS from that pull.
  let heartbeatDueAt: number | undefined;
  try {
    while (!context.signal?.aborted) {
      heartbeatDueAt ??= Date.now() + HEARTBEAT_MS;
      const waitMs = heartbeatDueAt - Date.now();
      let next: IteratorResult<T> | typeof HEARTBEAT;
      if (waitMs <= 0) {
        next = HEARTBEAT;
      } else {
        // Racing the same pending read on every heartbeat retains a waiter per beat until
        // the source speaks. Observe it once, even if it settles between pulls.
        if (!pending) {
          ready = false;
          pending = source.next();
          void pending.then(markReady, markReady);
        }
        const signal = context.signal;
        if (!ready && !signal?.aborted) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await new Promise<void>((resolve) => {
            wake = () => resolve();
            timer = setTimeout(resolve, waitMs);
            signal?.addEventListener("abort", wake, { once: true });
          });
          clearTimeout(timer);
          if (wake) signal?.removeEventListener("abort", wake);
          wake = undefined;
        }
        if (signal?.aborted) return;
        next = ready ? await pending : HEARTBEAT;
      }
      if (context.signal?.aborted) return;
      if (context.stillAuthorized && Date.now() - authorizedAt >= SESSION_RECHECK_MS) {
        if (!(await context.stillAuthorized())) throw new ORPCError("UNAUTHORIZED");
        if (context.signal?.aborted) return;
        authorizedAt = Date.now();
      }
      if (next === HEARTBEAT) {
        heartbeatDueAt = undefined;
        yield HEARTBEAT;
        continue;
      }
      pending = undefined;
      if (next.done) return;
      // A dropped event leaves `heartbeatDueAt` in place, including time spent deciding.
      if (forward && !(await forward(next.value))) continue;
      if (context.signal?.aborted) return;
      heartbeatDueAt = undefined;
      yield next.value;
    }
  } finally {
    controller.abort();
    // Not awaited: closing queues behind an in-flight read until the abort lands on it, and the
    // stream (including an UNAUTHORIZED end) must not wait for that.
    void source.return(undefined).catch(() => {});
  }
}

/** Interleaves streams in arrival order; one that fails ends the rest, and stopping ends them all. */
export async function* mergeStreams<T extends unknown[]>(
  ...sources: { [K in keyof T]: AsyncGenerator<T[K]> }
): AsyncGenerator<T[number]> {
  const streams: AsyncGenerator<T[number]>[] = sources;
  type Read =
    | { stream: AsyncGenerator<T[number]>; result: IteratorResult<T[number]> }
    | { error: unknown };
  // Racing the same idle read repeatedly retains every winning frame until that read settles.
  const ready: Read[] = [];
  let wake: (() => void) | undefined;
  let remaining = streams.length;
  function publish(read: Read) {
    if (!remaining) return;
    ready.push(read);
    wake?.();
  }
  function read(stream: AsyncGenerator<T[number]>) {
    void stream.next().then(
      (result) => publish({ stream, result }),
      (error: unknown) => publish({ error }),
    );
  }
  try {
    for (const stream of streams) read(stream);
    while (remaining > 0) {
      if (!ready.length) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
      const next = ready.shift()!;
      if ("error" in next) throw next.error;
      if (next.result.done) {
        remaining--;
        continue;
      }
      read(next.stream);
      yield next.result.value;
    }
  } finally {
    remaining = 0;
    ready.length = 0;
    for (const stream of streams) void stream.return(undefined).catch(() => {});
  }
}

export const SIGNAL_FAILURE_HOLD_MS = 30_000;
export async function* userChanges(
  userId: string,
  follow: ThreadEvents["followRosterChanges"],
  change: "roster" | "organizations",
  signal: AbortSignal,
) {
  if (!follow) return;
  try {
    for await (const source of follow(userId, signal)) yield source ?? change;
  } catch (error) {
    await abortableDelay(SIGNAL_FAILURE_HOLD_MS, signal);
    throw error;
  }
}

export function vaultScope(actor: Actor, vault?: SettingsScope, everySpace?: boolean) {
  return {
    userId: actor.userId,
    spaceId: actor.spaceId,
    vault,
    ...(everySpace ? { everySpace } : {}),
  };
}
