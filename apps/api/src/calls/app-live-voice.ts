import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type {
  InAppVoiceSession,
  JobPublisher,
  RealtimeFanout,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import type { OpenedLiveVoice, UserDeviceGateway } from "@rakazo/adapters";
import {
  defaultLiveRate,
  LiveVoiceBridge,
  OPENAI_COMPATIBLE_VOICE_PROVIDER_ID,
  resolveModelConnectionKey,
  VoiceProviderRefusedError,
  VoiceProviderUnavailableError,
  voiceCallModelProvider,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { admitSpeech, runAsTenant, settleSpeech } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { assertTeachingSendAllowed } from "../bots/taught-skills.js";
import { resolveThreadTarget } from "../threads/thread-target.js";
import {
  deploymentCallPrice,
  deploymentSupportsRealtime,
  MAX_DEPLOYMENT_LIVE_SECONDS,
} from "../voice/deployment-config.js";
import { hasDeploymentVoiceConsent } from "../voice/deployment-consent.js";
import { withSpeechCost } from "../voice/operator-cost.js";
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
    const screen = request.tools.some((tool) => tool.name === "screen");
    const fallbacks = modelProvider || screen ? [] : (deploymentPolicy?.liveFallbacks ?? []);
    const accountOf = (backup?: (typeof fallbacks)[number]) =>
      JSON.stringify([
        backup?.provider ?? providerId,
        backup?.pricing.model ?? loaded.cred.realtimeModel ?? "",
        "id" in loaded.cred ? loaded.cred.id : "",
        modelConnection?.credentialId,
      ]);
    const streaming = deploymentPolicy
      ? deploymentPolicy.connection.streaming
      : providerId === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID && loaded.cred.streaming;
    const services = [undefined, ...fallbacks].filter(
      (backup) =>
        expectedAccount === undefined || (!streaming && accountOf(backup) === expectedAccount),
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
      const override = backup ? undefined : deploymentPolicy?.connection.realtimeModel;
      // Screen control needs silent text input. Use the provider's standard model and
      // its matching rate, retaining the operator's cap. Custom endpoints have no default.
      const screenRate = screen && override ? defaultLiveRate(id) : undefined;
      const realtimeModel = screenRate ? undefined : override;
      const provider = await voiceProviderFor(deps, id, realtimeModel);
      if (streaming && screen) {
        throw new ClientError("BAD_REQUEST", "Screen control is unavailable.");
      }
      if (streaming ? !provider.openStreamingSession : !provider.openRealtimeSession) {
        throw new ClientError(
          "BAD_REQUEST",
          "Your configured voice provider does not support live speech-to-speech.",
        );
      }
      const configured =
        backup?.pricing ?? (deploymentPolicy && deploymentCallPrice(deploymentPolicy));
      const pricing = configured && screenRate ? { ...configured, ...screenRate } : configured;
      const maxDurationSeconds =
        pricing &&
        (pricing.microsPerUnit > 0
          ? Math.min(
              MAX_DEPLOYMENT_LIVE_SECONDS,
              Math.floor(pricing.maxRequestMicros / pricing.microsPerUnit),
            )
          : MAX_DEPLOYMENT_LIVE_SECONDS);
      if (pricing && !maxDurationSeconds) {
        throw new ClientError(
          "BAD_REQUEST",
          "Deployment voice reservation is too small for a live call.",
        );
      }
      const voiceId =
        backup?.voiceId ??
        (deploymentPolicy
          ? await includedBotVoice(
              request.voiceId,
              deploymentPolicy,
              provider,
              loaded.apiKey,
              voiceContext(actor, request.signal),
              streaming ? "speech" : "realtime",
            )
          : (request.voiceId ?? loaded.cred.voiceId));
      request.signal?.throwIfAborted();
      const speechCostId = pricing
        ? await admitSpeech(deps.prisma, actor, id, streaming ? "transcribe" : "live", pricing)
        : undefined;
      const cancelledBeforeDispatch = request.signal?.aborted;
      let session: InAppVoiceSession;
      try {
        request.signal?.throwIfAborted();
        const openSession = async () => {
          if (streaming) {
            return provider.openStreamingSession!(
              {
                apiKey: loaded.apiKey,
                voiceId,
                language: request.language,
                onEvent: request.onEvent,
                signal: request.signal,
              },
              voiceContext(actor, request.signal),
            );
          }
          return provider.openRealtimeSession!(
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
        };
        session = await withVoiceConnection(
          modelProvider ?? id,
          Boolean(modelProvider) || loaded.linked,
          openSession,
        );
      } catch (error) {
        const limited = error instanceof ClientError && error.code === "VOICE_RATE_LIMITED";
        // A timeout or cancellation after dispatch can still leave a billable session.
        const refused =
          limited ||
          error instanceof VoiceAccountError ||
          error instanceof VoiceProviderRefusedError;
        if (speechCostId && pricing && (cancelledBeforeDispatch || refused)) {
          await bestEffort(
            "live-voice.release-unused-reservation",
            settleSpeech(deps.prisma, speechCostId, {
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
      if (!speechCostId || !pricing || !maxDurationSeconds) return opened;
      return meteredSession(deps, actor, opened, speechCostId, pricing.model, maxDurationSeconds);
    }
    throw lastError;
  });
}

function meteredSession(
  deps: VoiceDeps,
  actor: Actor,
  opened: OpenedLiveVoice,
  speechCostId: string,
  model: string,
  maxDurationSeconds: number,
): OpenedLiveVoice {
  const { session } = opened;
  const startedAt = Date.now();
  let settled = false;
  const settleDeploymentSession = async () => {
    if (settled) return;
    settled = true;
    const elapsed = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    const seconds = Math.min(maxDurationSeconds, elapsed);
    const live = "liveUsage" in session ? session.liveUsage?.() : undefined;
    await bestEffort(
      "live-voice.settle-deployment-speech",
      runAsTenant(actor, () =>
        settleSpeech(deps.prisma, speechCostId, {
          model,
          unit: "seconds",
          units: seconds,
          ...(live && { live }),
        }),
      ),
    );
  };
  const audio = {
    appendAudio: (payload: string) => session.appendAudio(payload),
    close: async () => {
      try {
        await session.close();
      } finally {
        await settleDeploymentSession();
      }
    },
  };
  if ("speak" in session) {
    return {
      ...opened,
      maxDurationSeconds,
      session: {
        ...audio,
        speak: (text, signal, writeAudio) =>
          runAsTenant(actor, async () => {
            await withSpeechCost(
              deps,
              actor,
              { deployment: true, cred: { provider: opened.provider } },
              { operation: "synthesize", text, signal },
              async () => {
                await session.speak(text, signal, writeAudio);
                return {};
              },
            );
          }),
      },
    };
  }
  return {
    ...opened,
    maxDurationSeconds,
    session: {
      ...audio,
      delegates: session.delegates,
      interrupt: session.interrupt?.bind(session),
      appendImage: session.appendImage?.bind(session),
      appendText: session.appendText?.bind(session),
      instruct: (text) => session.instruct(text),
      toolResult: (callId, output, respond) => session.toolResult(callId, output, respond),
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
