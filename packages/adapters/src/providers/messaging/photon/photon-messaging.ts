import type { MessagingCapabilities } from "@rakazo/adapter-kit";
import { asRecord } from "@rakazo/core";
import type { MessagingPlatform } from "../../../messaging/chat-sdk-surface.js";
import {
  IMESSAGE_BASE_CAPABILITIES,
  imessageTransport,
} from "../../../messaging/imessage-platform.js";
import type { MessagingMountContext } from "../../../messaging/messaging-platform-descriptor.js";
import {
  defineMessagingPlatform,
  mountNamedPlatforms,
  readNamedEnvEntries,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";
import { LazyPhotonAdapter } from "./lazy-adapter.js";

const PHOTON_CAPABILITIES = {
  ...IMESSAGE_BASE_CAPABILITIES,
  files: true,
} as const satisfies MessagingCapabilities;

/**
 * iMessage through Photon (Spectrum Cloud). Without a webhook secret the
 * API process consumes Spectrum's outbound gRPC stream, so no public URL is
 * needed; other processes only send. With one, Spectrum posts signed
 * webhooks to /api/v1/messaging/webhook/photon and nothing streams.
 */
export const photonMessaging = defineMessagingPlatform({
  env: {
    photonProjectId: { name: "PHOTON_PROJECT_ID", required: true },
    photonProjectSecret: { name: "PHOTON_PROJECT_SECRET", required: true },
    photonWebhookSecret: { name: "PHOTON_WEBHOOK_SECRET" },
    /** Extra named Photon projects (PHOTON_PROJECT_ID_<NAME>), each with its own number. */
    photonProjects: { read: photonProjectsFromEnv },
  },
  mount(env, options) {
    return photonPlatform(
      "photon",
      {
        name: "",
        projectId: env.photonProjectId,
        projectSecret: env.photonProjectSecret,
        webhookSecret: env.photonWebhookSecret,
      },
      options,
    );
  },
  named(env, options) {
    // Two providers on one project would both consume its single stream.
    return mountNamedPlatforms({
      prefix: "photon",
      defaultMounted: options.defaultMounted,
      defaultKey: env.photonProjectId,
      entries: env.photonProjects,
      keyOf: (project) => project.projectId,
      duplicateWarning: "skipping Photon project that reuses another provider's project",
      mount: (provider, project) => photonPlatform(provider, project, options),
    });
  },
});

/** One extra Photon project, mounted as provider `photon-<name>`. */
export interface PhotonProjectCredentials {
  name: string;
  projectId: string;
  projectSecret: string;
  webhookSecret?: string | undefined;
}

const PHOTON_NAMED_PROJECT = /^PHOTON_PROJECT_ID_([A-Z0-9]+)$/;

/**
 * Extra Photon projects from PHOTON_PROJECT_ID_<NAME> plus
 * PHOTON_PROJECT_SECRET_<NAME> (and optionally PHOTON_WEBHOOK_SECRET_<NAME>).
 * Photon gives each person a different number in each project, so one person
 * can link a different Rakazo bot to each, as with named Telegram bots.
 * <NAME> is letters and digits only and becomes the provider id
 * `photon-<name>` (lowercased), which also names its webhook route.
 */
export function photonProjectsFromEnv(
  env: Record<string, string | undefined>,
): PhotonProjectCredentials[] {
  return readNamedEnvEntries<PhotonProjectCredentials>(
    env,
    PHOTON_NAMED_PROJECT,
    (suffix, projectId) => {
      const projectSecret = env[`PHOTON_PROJECT_SECRET_${suffix}`]?.trim();
      if (!projectSecret) return undefined;
      const webhookSecret = env[`PHOTON_WEBHOOK_SECRET_${suffix}`]?.trim() || undefined;
      return { projectId, projectSecret, webhookSecret };
    },
  );
}

function photonPlatform(
  provider: string,
  project: PhotonProjectCredentials,
  options: MessagingMountContext,
): MessagingPlatform {
  const adapter = new LazyPhotonAdapter({
    projectId: project.projectId,
    projectSecret: project.projectSecret,
    webhookSecret: project.webhookSecret,
    pollInboundMessages: options.pollInboundMessages ?? false,
  });
  return {
    provider,
    adapterName: "imessage",
    outbound: { markdown: true },
    capabilities: PHOTON_CAPABILITIES,
    adapter,
    channelName: photonGroupName,
    fetchGroupInfo: (threadId) => adapter.fetchGroupInfo(threadId),
    transport: photonTransport,
    sentAt: photonSentAt,
  };
}

function photonGroupName(raw: unknown): string | null {
  const space = asRecord(asRecord(raw)?.space);
  if (!space) return null;
  return stringField(space, "displayName") ?? stringField(space, "name") ?? null;
}

function photonTransport(raw: unknown): string | null {
  const sender = asRecord(asRecord(raw)?.sender);
  return imessageTransport(sender?.service);
}

function photonSentAt(raw: unknown): Date | null {
  const timestamp = asRecord(raw)?.timestamp;
  if (timestamp instanceof Date) {
    return Number.isNaN(timestamp.getTime()) ? null : timestamp;
  }
  if (typeof timestamp !== "string" || !timestamp) return null;
  const parsed = new Date(timestamp);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
