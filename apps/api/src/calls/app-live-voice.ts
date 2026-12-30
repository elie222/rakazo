import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type {
  JobPublisher,
  RealtimeFanout,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import type { OpenedLiveVoice, UserDeviceGateway } from "@rakazo/adapters";
import {
  defaultLiveRate,
  LiveVoiceBridge,
  resolveModelConnectionKey,
  VoiceProviderUnavailableError,
  voiceCallModelProvider,
  voiceCatalogEntry,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient, SpeechPrice, ThreadEvents } from "@rakazo/db";
import {
  admitLiveSpeech,
  largestLiveHoldSeconds,
  longestHoldSeconds,
  recordLiveSpeechProgress,
  renewLiveSpeech,
  runAsTenant,
  settleSpeech,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { assertTeachingSendAllowed } from "../bots/taught-skills.js";
import { resolveThreadTarget } from "../threads/thread-target.js";
import {
  deploymentSupportsRealtime,
  MAX_DEPLOYMENT_LIVE_SECONDS,
  MIN_DEPLOYMENT_LIVE_SECONDS,
} from "../voice/deployment-config.js";
import { hasDeploymentVoiceConsent } from "../voice/deployment-consent.js";
import { speechRefused } from "../voice/operator-cost.js";
import { includedBotVoice } from "./bot-voice.js";
import type { VoiceDeps } from "./voice.js";
import {
  loadDefaultVoiceCredential,
  voiceContext,
  voiceProviderFor,
  withVoiceConnection,
} from "./voice.js";

type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** Opens the live session of a call in the app with the account's own or the deployment's voice. */
export async function openInAppRealtime(
  deps: VoiceDeps,
  actor: Actor,
  request: Omit<RealtimeVoiceSessionRequest, "apiKey">,
  /** A call that goes on in a new session must not move to another way of paying for it. */
  expectedAccount?: string,
): Promise<OpenedLiveVoice> {
  return runAsTenant(actor, async () => {
    const loaded = await loadDefaultVoiceCredential(deps, actor, undefined, request.signal);
    if (!loaded) {
      throw new ClientError(
        "BAD_REQUEST",
        "Connect a realtime voice provider (OpenAI, Google Gemini, or xAI) in Voice settings.",
      );
    }
    const providerId = loaded.cred.provider;
    const deploymentPolicy = loaded.deployment ? deps.env?.deploymentVoice : undefined;
    if (deploymentPolicy) {
      if (!deploymentSupportsRealtime(deploymentPolicy)) {
        throw new ClientError(
          "BAD_REQUEST",
          "Deployment voice is not configured for live speech-to-speech sessions.",
        );
      }
      const allowed = await hasDeploymentVoiceConsent(deps.prisma, actor, deploymentPolicy, {
        synthesize: true,
        transcribe: true,
      });
      if (!allowed) {
        throw new ClientError(
          "FORBIDDEN",
          "Allow voice audio sharing before starting a live call.",
        );
      }
    }
    // Without that connection the call is refused: any other one is billed elsewhere.
    const modelProvider = voiceCallModelProvider(providerId, loaded.cred.realtimeModel);
    const modelConnection = modelProvider
      ? await withVoiceConnection(modelProvider, true, () =>
          resolveModelConnectionKey(
            { prisma: deps.prisma, secretStore: deps.secrets },
            { userId: actor.userId, spaceId: actor.spaceId },
            modelProvider,
            { signal: request.signal },
          ),
        )
      : undefined;
    const personalModel =
      !loaded.deployment && voiceCatalogEntry(providerId)?.optionalRealtime
        ? loaded.cred.realtimeModel || undefined
        : undefined;
    const screen = request.tools.some((tool) => tool.name === "screen");
    const fallbacks = modelProvider || screen ? [] : (deploymentPolicy?.liveFallbacks ?? []);
    const accountOf = (backup?: (typeof fallbacks)[number]) =>
      JSON.stringify([
        backup?.provider ?? providerId,
        backup?.pricing.model ?? loaded.cred.realtimeModel ?? "",
        "id" in loaded.cred ? loaded.cred.id : "",
        modelConnection?.credentialId,
        personalModel && "secretId" in loaded.cred ? loaded.cred.secretId : undefined,
      ]);
    const services = [undefined, ...fallbacks].filter(
      (backup) => expectedAccount === undefined || accountOf(backup) === expectedAccount,
    );
    if (!services.length) {
      throw new ClientError(
        "BAD_REQUEST",
        "Your voice settings changed during the call. Start a new call to use them.",
      );
    }
    let lastError: unknown;
    for (const backup of services) {
      request.signal?.throwIfAborted();
      if (
        backup &&
        !(await hasDeploymentVoiceConsent(deps.prisma, actor, backup, {
          synthesize: true,
          transcribe: true,
        }))
      )
        continue;
      const id = backup?.provider ?? providerId;
      const override = backup
        ? undefined
        : (deploymentPolicy?.connection.realtimeModel ?? personalModel);
      // Screen control needs silent text input. Use the provider's standard model and
      // its matching rate, retaining the operator's cap. Custom endpoints have no default.
      const screenRate = screen && override ? defaultLiveRate(id) : undefined;
      const realtimeModel = screenRate ? undefined : override;
      const provider = await voiceProviderFor(deps, id, {
        realtimeModel,
        defaultLiveCaptions: Boolean(personalModel),
      });
      if (!provider.openRealtimeSession) {
        throw new ClientError(
          "BAD_REQUEST",
          "Your configured voice provider does not support live speech-to-speech.",
        );
      }
      const configured = backup?.pricing ?? deploymentPolicy?.pricing.live;
      const pricing = configured && screenRate ? { ...configured, ...screenRate } : configured;
      const voiceId =
        backup?.voiceId ??
        (deploymentPolicy
          ? await includedBotVoice(
              request.voiceId,
              deploymentPolicy,
              provider,
              loaded.apiKey,
              voiceContext(actor, request.signal),
              "realtime",
            )
          : (request.voiceId ?? loaded.cred.voiceId));
      request.signal?.throwIfAborted();
      const hold = pricing
        ? await admitLiveSpeech(
            deps.prisma,
            actor,
            id,
            pricing,
            longestLiveSeconds(),
            MIN_DEPLOYMENT_LIVE_SECONDS,
          )
        : undefined;
      const cancelledBeforeDispatch = request.signal?.aborted;
      let session: RealtimeVoiceSession;
      try {
        request.signal?.throwIfAborted();
        const openSession = async () =>
          provider.openRealtimeSession!(
            {
              ...request,
              apiKey: modelConnection?.apiKey ?? backup?.connection.plaintext ?? loaded.apiKey,
              voiceId,
              // GPT Live cannot act on the screen. On a key, such a call takes the key's standard
              // model; on a sign-in it is refused, as that model would be billed elsewhere.
              model:
                backup?.pricing.model ??
                realtimeModel ??
                ((((request.delegation && !screen) || modelProvider) &&
                  loaded.cred.realtimeModel) ||
                  undefined),
            },
            voiceContext(actor, request.signal),
          );
        session = await withVoiceConnection(
          modelProvider ?? id,
          Boolean(modelProvider) || loaded.linked,
          openSession,
        );
      } catch (error) {
        const limited = error instanceof ClientError && error.code === "VOICE_RATE_LIMITED";
        // A timeout or cancellation after dispatch can still leave a billable session.
        if (hold && pricing && (cancelledBeforeDispatch || speechRefused(error))) {
          await bestEffort(
            "live-voice.release-unused-reservation",
            settleSpeech(deps.prisma, hold.id, {
              model: pricing.model,
              unit: "seconds",
              units: 0,
            }),
          );
        }
        request.signal?.throwIfAborted();
        if (!limited && !(error instanceof VoiceProviderUnavailableError)) throw error;
        lastError = error;
        continue;
      }
      if (backup)
        getLogger().info("live voice fallback connected", { primary: providerId, provider: id });
      const opened = { provider: id, session, account: accountOf(backup) };
      if (!hold || !pricing) return opened;
      return meteredSession(deps, actor, opened, hold, pricing, {
        end: () => request.onEvent({ type: "closed", error: "Call duration limit reached." }),
        timeLimit: (endsAt) =>
          request.onEvent(endsAt ? { type: "time_limit", endsAt } : { type: "time_limit" }),
      });
    }
    throw lastError;
  });
}

/** How long one live hold covers: the deployment's longest speech hold, else the built-in cap. */
function longestLiveSeconds() {
  return longestHoldSeconds("speech") ?? MAX_DEPLOYMENT_LIVE_SECONDS;
}

/** A hold is renewed this long before it runs out. */
const RENEW_BEFORE_MS = 60_000;
/** How often a running session records how long it has lasted. */
const PROGRESS_INTERVAL_MS = 60_000;

/**
 * A deployment-paid session limited to the time its holds cover. Shortly before they run out it
 * reserves again; when nothing more can be funded, `end` closes the call at the limit. While the
 * credits, not the longest hold, set where it ends, `timeLimit` tells the caller. Closing settles
 * the exact duration.
 */
function meteredSession(
  deps: VoiceDeps,
  actor: Actor,
  opened: OpenedLiveVoice,
  hold: { id: string; seconds: number },
  pricing: SpeechPrice,
  { end, timeLimit }: { end: () => void; timeLimit: (endsAt?: string) => void },
): OpenedLiveVoice {
  const { session } = opened;
  const startedAt = Date.now();
  let limitSeconds = hold.seconds;
  let segment = 0;
  let exhausted = false;
  let limited = false;
  // A hold shorter than the longest one took all the credits allow: the call ends there.
  const showLimit = (finalHold: boolean) => {
    if (finalHold) {
      limited = true;
      timeLimit(new Date(startedAt + limitSeconds * 1000).toISOString());
    } else if (limited) {
      limited = false;
      timeLimit();
    }
  };
  showLimit(hold.seconds < largestLiveHoldSeconds(pricing, longestLiveSeconds()));
  let settled = false;
  let renewing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsedSeconds = () => Math.max(1, Math.round((Date.now() - startedAt) / 1000));
  const progress = setInterval(() => {
    void bestEffort(
      "live-voice.record-progress",
      recordLiveSpeechProgress(deps.prisma, hold.id, elapsedSeconds()),
    );
  }, PROGRESS_INTERVAL_MS);
  const renew = async () => {
    const seconds = await bestEffort(
      "live-voice.renew-hold",
      renewLiveSpeech(deps.prisma, hold.id, segment + 1, pricing, longestLiveSeconds()),
    );
    if (seconds) {
      segment += 1;
      limitSeconds += seconds;
    } else exhausted = true;
    showLimit(exhausted || (seconds ?? 0) < largestLiveHoldSeconds(pricing, longestLiveSeconds()));
  };
  const schedule = () => {
    if (settled) return;
    const left = startedAt + limitSeconds * 1000 - Date.now();
    if (exhausted) {
      timer = setTimeout(end, Math.max(0, left));
      return;
    }
    timer = setTimeout(
      () => {
        renewing = renew().finally(() => {
          renewing = undefined;
          schedule();
        });
      },
      Math.max(0, left - RENEW_BEFORE_MS),
    );
  };
  schedule();
  const settleDeploymentSession = async () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearInterval(progress);
    // A renewal in flight finishes first, so its hold is settled with the rest.
    await renewing;
    const seconds = Math.min(limitSeconds, elapsedSeconds());
    const live = session.liveUsage?.();
    await bestEffort(
      "live-voice.settle-deployment-speech",
      runAsTenant(actor, () =>
        settleSpeech(deps.prisma, hold.id, {
          model: pricing.model,
          unit: "seconds",
          units: seconds,
          ...(live && { live }),
        }),
      ),
    );
  };
  return {
    ...opened,
    session: {
      delegates: session.delegates,
      historySeeded: session.historySeeded,
      interrupt: session.interrupt?.bind(session),
      appendImage: session.appendImage?.bind(session),
      appendText: session.appendText?.bind(session),
      appendAudio: (payload) => session.appendAudio(payload),
      instruct: (text) => session.instruct(text),
      toolResult: (callId, output, respond) => session.toolResult(callId, output, respond),
      close: async () => {
        try {
          await session.close();
        } finally {
          await settleDeploymentSession();
        }
      },
    },
  };
}

/** Composes `/api/voice/live` upgrades ahead of desktop device upgrades when calls are enabled. */
export function apiLiveVoice(
  enabled: boolean,
  deps: VoiceDeps & {
    prisma: PrismaClient;
    userDevices?: UserDeviceGateway;
    events: ThreadEvents;
    jobs: JobPublisher;
    realtime: Pick<RealtimeFanout, "subscribe">;
    authenticate: (request: Request) => Promise<Actor | null>;
    trustedOrigin: (origin: string) => boolean;
  },
  fallback?: { handleUpgrade: UpgradeListener },
): { upgrade?: { handleUpgrade: UpgradeListener }; close: () => Promise<void> } {
  if (!enabled) return { upgrade: fallback, close: async () => undefined };
  const bridge = new LiveVoiceBridge({
    prisma: deps.prisma,
    userDevices: deps.userDevices,
    events: deps.events,
    jobs: deps.jobs,
    realtime: deps.realtime,
    authenticate: deps.authenticate,
    trustedOrigin: deps.trustedOrigin,
    resolveBotThread: async (actor, botId) => {
      const target = await resolveThreadTarget(deps.prisma, actor, { botId });
      return target.kind === "bot" ? { botId: target.botId, threadId: target.threadId } : null;
    },
    assertCanSend: (actor, botId) => assertTeachingSendAllowed(deps.prisma, actor, botId),
    openRealtime: (actor, request, account) => openInAppRealtime(deps, actor, request, account),
  });
  return {
    upgrade: {
      handleUpgrade: (request, socket, head) => {
        if (bridge.handleUpgrade(request, socket, head)) return;
        if (fallback) fallback.handleUpgrade(request, socket, head);
        else socket.destroy();
      },
    },
    close: () => bridge.close(),
  };
}
