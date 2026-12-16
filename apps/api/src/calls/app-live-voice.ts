import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type {
  JobPublisher,
  RealtimeFanout,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import type { UserDeviceGateway } from "@rakazo/adapters";
import { LiveVoiceBridge } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { admitSpeech, runAsTenant, settleSpeech } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { assertTeachingSendAllowed } from "../bots/taught-skills.js";
import { resolveThreadTarget } from "../threads/thread-target.js";
import { hasCredentialVoiceConsent } from "../voice/credential-consent.js";
import { deploymentSupportsRealtime } from "../voice/deployment-config.js";
import { hasDeploymentVoiceConsent } from "../voice/deployment-consent.js";
import { includedBotVoice } from "./bot-voice.js";
import type { VoiceDeps } from "./voice.js";
import {
  loadDefaultVoiceCredential,
  voiceContext,
  voiceProviderFor,
  withVoiceConnection,
} from "./voice.js";

type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
const MAX_DEPLOYMENT_LIVE_SECONDS = 600;

async function openInAppRealtime(
  deps: VoiceDeps,
  actor: Actor,
  request: Omit<RealtimeVoiceSessionRequest, "apiKey">,
): Promise<{ provider: string; session: RealtimeVoiceSession; maxDurationSeconds?: number }> {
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
    } else {
      const consents = await Promise.all(
        (["synthesize", "transcribe"] as const).map((operation) =>
          hasCredentialVoiceConsent(deps.prisma, actor, providerId, loaded.apiKey, operation),
        ),
      );
      if (!consents.every(Boolean)) {
        throw new ClientError(
          "FORBIDDEN",
          "Allow voice audio sharing in Voice settings before starting a live call.",
        );
      }
    }
    const provider = await voiceProviderFor(deps, providerId);
    if (!provider.openRealtimeSession) {
      throw new ClientError(
        "BAD_REQUEST",
        "Your configured voice provider does not support live speech-to-speech.",
      );
    }
    const pricing = deploymentPolicy?.pricing.transcribe;
    const maxDurationSeconds =
      deploymentPolicy && pricing
        ? pricing.microsPerUnit > 0
          ? Math.min(
              MAX_DEPLOYMENT_LIVE_SECONDS,
              Math.floor(pricing.maxRequestMicros / pricing.microsPerUnit),
            )
          : MAX_DEPLOYMENT_LIVE_SECONDS
        : undefined;
    if (deploymentPolicy && (!maxDurationSeconds || maxDurationSeconds < 1)) {
      throw new ClientError(
        "BAD_REQUEST",
        "Deployment voice reservation is too small for a live call.",
      );
    }
    const voiceId = deploymentPolicy
      ? await includedBotVoice(
          request.voiceId,
          deploymentPolicy,
          provider,
          loaded.apiKey,
          voiceContext(actor, request.signal),
          "realtime",
        )
      : (request.voiceId ?? loaded.cred.voiceId);
    request.signal?.throwIfAborted();
    const speechCostId = deploymentPolicy
      ? await admitSpeech(
          deps.prisma,
          actor,
          providerId,
          "transcribe",
          deploymentPolicy.pricing.transcribe,
        )
      : undefined;
    const session = await withVoiceConnection(providerId, loaded.linked, () =>
      provider.openRealtimeSession!(
        { ...request, apiKey: loaded.apiKey, voiceId },
        voiceContext(actor, request.signal),
      ),
    );
    if (!speechCostId || !deploymentPolicy || !pricing || !maxDurationSeconds) {
      return { provider: providerId, session };
    }
    const startedAt = Date.now();
    let settled = false;
    const settleDeploymentSession = async () => {
      if (settled) return;
      settled = true;
      const elapsed = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const seconds = Math.min(maxDurationSeconds, elapsed);
      await bestEffort(
        "live-voice.settle-deployment-speech",
        runAsTenant(actor, () =>
          settleSpeech(deps.prisma, speechCostId, {
            model: pricing.model,
            unit: "seconds",
            units: seconds,
          }),
        ),
      );
    };
    return {
      provider: providerId,
      maxDurationSeconds,
      session: {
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
  });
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
    openRealtime: (actor, request) => openInAppRealtime(deps, actor, request),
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
