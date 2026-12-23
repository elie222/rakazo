import type { MessagingCapabilities } from "@rakazo/adapter-kit";
import type { Message, PostableMarkdown } from "chat";
import { z } from "zod";
import type { MessagingPlatform } from "../../../messaging/chat-sdk-surface.js";
import type { DeploymentMessagingProviderCodec } from "../../../messaging/deployment-messaging-settings.js";
import { isPermanentHttpSendError } from "../../../messaging/http-send-error.js";
import { IMESSAGE_BASE_CAPABILITIES } from "../../../messaging/imessage-platform.js";
import { lazyChatAdapter } from "../../../messaging/lazy-chat-adapter.js";
import type { MessagingMountContext } from "../../../messaging/messaging-platform-descriptor.js";
import {
  asRecord,
  defineMessagingPlatform,
  MESSAGING_SEND_TIMEOUT_MS,
} from "../../../messaging/messaging-platform-descriptor.js";
import {
  clampLinqIdempotencyKey,
  linqEventOwnerPhone,
  linqEventSenderPhone,
  linqGroupName,
  linqOutbound,
  linqParticipants,
  linqSentAt,
  linqTransport,
  normalizeE164,
  parseLinqStatuses,
} from "./linq-helpers.js";

/** Shared capability descriptor for both deployment-wide and personal Linq connections. */
export const LINQ_CAPABILITIES = {
  ...IMESSAGE_BASE_CAPABILITIES,
  files: true,
} as const satisfies MessagingCapabilities;

interface LinqConnectionConfig {
  provider: "linq";
  enabled: boolean;
  apiKey: string;
  signingSecret: string;
  phoneNumber: string;
  baseUrl?: string | undefined;
}

const LinqConnectionConfigSchema = z.object({
  provider: z.literal("linq"),
  enabled: z.boolean().default(true),
  apiKey: z.string().trim().min(1).max(16_384),
  signingSecret: z.string().trim().min(1).max(16_384),
  phoneNumber: z
    .string()
    .trim()
    .transform((value, ctx) => {
      const normalized = normalizeE164(value);
      if (!normalized) {
        ctx.addIssue({ code: "custom", message: "phoneNumber must be E.164" });
        return z.NEVER;
      }
      return normalized;
    }),
  baseUrl: z
    .string()
    .trim()
    .url()
    .refine((value) => value.startsWith("https://"), {
      message: "baseUrl must use https://",
    })
    .optional(),
});

/**
 * Deployment-owned encrypted Linq texting connection stored in `integration_provider_configs`.
 * API and worker both read the same encrypted row so pause/enable and credential rotation apply
 * across processes without restarting.
 */
export const linqDeploymentCodec: DeploymentMessagingProviderCodec<LinqConnectionConfig> = {
  provider: "linq",
  parse: (raw) => LinqConnectionConfigSchema.parse(raw),
  summarize: (config) => ({
    provider: config.provider,
    enabled: config.enabled,
    address: config.phoneNumber,
  }),
  mount: (config, context) => createLinqPlatform(config, context),
};

export const linqMessaging = defineMessagingPlatform({
  env: {
    linqApiKey: { name: "LINQ_API_KEY", required: true },
    linqSigningSecret: { name: "LINQ_SIGNING_SECRET", required: true },
    linqPhoneNumber: { name: "LINQ_PHONE_NUMBER", required: true },
    linqApiUrl: { name: "LINQ_API_URL" },
  },
  mount(env, options) {
    const phoneNumber = normalizeE164(env.linqPhoneNumber);
    if (!phoneNumber) {
      throw new Error("LINQ_PHONE_NUMBER must be a valid E.164 phone number");
    }
    return createLinqPlatform(
      {
        apiKey: env.linqApiKey,
        signingSecret: env.linqSigningSecret,
        phoneNumber,
        baseUrl: env.linqApiUrl,
      },
      options,
    );
  },
});

type LinqSdkClient = {
  withOptions(options: {
    maxRetries?: number;
    timeout?: number;
    baseURL?: string;
    fetch?: typeof globalThis.fetch;
  }): LinqSdkClient;
  messages: {
    create(params: Record<string, unknown>, ...rest: unknown[]): Promise<unknown>;
  };
};

type LinqConcreteAdapter = {
  apiClient: LinqSdkClient | null;
  parseMessage(raw: unknown): Message<unknown>;
  postMessage(
    threadId: string,
    message: string | PostableMarkdown,
    options?: { idempotencyKey?: string },
  ): Promise<{ id: string; raw?: unknown }>;
  encodeThreadId(platformData: {
    chatId: string;
    isGroup?: boolean;
    pendingHandle?: string;
  }): string;
  decodeThreadId(threadId: string): { chatId: string; isGroup?: boolean; pendingHandle?: string };
  fetchThread(threadId: string): Promise<{ channelName?: string; isDM: boolean }>;
  isDM(threadId: string): boolean;
};

/** Builds a Linq texting MessagingPlatform from either env or encrypted deployment settings. */
export function createLinqPlatform(
  config: Pick<LinqConnectionConfig, "apiKey" | "signingSecret" | "phoneNumber" | "baseUrl">,
  options: MessagingMountContext = {},
): MessagingPlatform {
  const lineNumber = normalizeE164(config.phoneNumber);
  if (!lineNumber) {
    throw new Error("Linq phoneNumber must be a valid E.164 phone number");
  }
  const baseURL = options.linqTransport?.baseURL ?? config.baseUrl;
  if (baseURL !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(baseURL);
    } catch {
      throw new Error("Linq baseUrl must be a valid https:// URL");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("Linq baseUrl must use https://");
    }
  }
  let loadedAdapter: LinqConcreteAdapter | undefined;

  const adapter = lazyChatAdapter(
    "linq",
    async () => {
      const { createLinqAdapter } = await import("@linqapp/chat-sdk-adapter");
      const linq = createLinqAdapter({
        apiKey: config.apiKey,
        signingSecret: config.signingSecret,
        ...(baseURL ? { baseURL } : {}),
      }) as unknown as LinqConcreteAdapter;

      // Keep retry ownership with Rakazo's outbox and bound each send to the shared send budget.
      if (linq.apiClient) {
        const bounded = linq.apiClient.withOptions({
          maxRetries: 0,
          timeout: MESSAGING_SEND_TIMEOUT_MS,
          ...(options.linqTransport?.fetch ? { fetch: options.linqTransport.fetch } : {}),
        });
        // Ensure a pending openDM send always leaves from this connection's configured line.
        const rawCreate = bounded.messages.create.bind(bounded.messages);
        bounded.messages.create = (params, ...rest) =>
          rawCreate({ from: lineNumber, ...params }, ...rest);
        linq.apiClient = bounded;
      }

      // Override parseMessage so Rakazo enforces configured-line filtering and strict E.164 sender
      // identity (the upstream adapter puts Linq's UUID in author.userId).
      const originalParse = linq.parseMessage.bind(linq);
      linq.parseMessage = (raw: unknown) => {
        const parsed = originalParse(raw);
        const record = asRecord(raw);
        const isOutbound =
          record?.direction === "outbound" ||
          record?.is_from_me === true ||
          asRecord(record?.sender_handle)?.is_me === true;
        const owner = linqEventOwnerPhone(raw);
        const sender = linqEventSenderPhone(raw);

        // Fail closed: drop outbound echoes, non-E.164 senders, or events whose owner phone
        // is missing or belongs to another Linq line.
        if (isOutbound || !sender || owner !== lineNumber) {
          parsed.author = {
            ...parsed.author,
            isSystem: true,
          };
          return parsed;
        }

        parsed.author = {
          ...parsed.author,
          userId: sender,
          userName: sender,
          fullName: sender,
          isBot: false,
          isMe: false,
          isSystem: false,
        };
        parsed.attachments = parsed.attachments.filter(
          (attachment) => !attachment.url || attachment.url.startsWith("https://"),
        );
        return parsed;
      };

      loadedAdapter = linq;
      return linq as unknown as Parameters<typeof lazyChatAdapter>[1] extends () => Promise<infer A>
        ? A
        : never;
    },
    {
      encodeThreadId: (data: unknown) => {
        const platformData = data as { chatId: string; isGroup?: boolean; pendingHandle?: string };
        return loadedAdapter
          ? loadedAdapter.encodeThreadId(platformData)
          : encodeLinqThreadId(platformData);
      },
      decodeThreadId: (threadId: string) =>
        loadedAdapter ? loadedAdapter.decodeThreadId(threadId) : decodeLinqThreadId(threadId),
      isDM: (threadId: string) =>
        loadedAdapter
          ? loadedAdapter.isDM(threadId)
          : decodeLinqThreadId(threadId).isGroup === false,
    },
  );

  return {
    provider: "linq",
    address: lineNumber,
    outbound: linqOutbound,
    capabilities: LINQ_CAPABILITIES,
    adapter,
    postOnce: async (threadId, message, idempotencyKey) => {
      if (!loadedAdapter) {
        throw new Error("Linq adapter is not initialized");
      }
      const sent = await loadedAdapter.postMessage(threadId, message, {
        idempotencyKey: clampLinqIdempotencyKey(idempotencyKey),
      });
      const transport = linqTransport(sent.raw);
      return { id: sent.id, ...(transport ? { transport } : {}) };
    },
    peekStatuses: (payload) => parseLinqStatuses(payload, lineNumber),
    isPermanentSendError: isPermanentHttpSendError,
    participants: (raw) => linqParticipants(raw, lineNumber),
    rosterAt: linqSentAt,
    channelName: linqGroupName,
    fetchChannelName: linqChannelNames(() => loadedAdapter),
    transport: linqTransport,
    sentAt: linqSentAt,
  };
}

/** How long a looked-up Linq group name is cached before re-fetching. */
const LINQ_CHANNEL_NAME_TTL_MS = 60 * 60_000;

function linqChannelNames(
  getAdapter: () => LinqConcreteAdapter | undefined,
  now = Date.now,
): (threadId: string) => Promise<string | null> {
  const names = new Map<string, { name: Promise<string | null>; expiresAt: number }>();
  return (threadId) => {
    const cached = names.get(threadId);
    if (cached && cached.expiresAt > now()) return cached.name;
    const adapter = getAdapter();
    if (!adapter) return Promise.resolve(null);
    const name = adapter
      .fetchThread(threadId)
      .then((info) => (info.isDM ? null : (info.channelName ?? null)));
    const entry = { name, expiresAt: now() + LINQ_CHANNEL_NAME_TTL_MS };
    names.set(threadId, entry);
    name.catch(() => {
      if (names.get(threadId) === entry) names.delete(threadId);
    });
    return name;
  };
}

function encodeLinqThreadId(platformData: {
  chatId: string;
  isGroup?: boolean;
  pendingHandle?: string;
}): string {
  if (platformData.pendingHandle) return `linq:pending:${platformData.pendingHandle}`;
  return `linq:${platformData.chatId}`;
}

function decodeLinqThreadId(threadId: string): {
  chatId: string;
  isGroup?: boolean;
  pendingHandle?: string;
} {
  const [prefix, chatId, kind] = threadId.split(":");
  if (prefix !== "linq" || !chatId) throw new Error(`Invalid Linq thread ID: ${threadId}`);
  if (chatId === "pending") {
    const pendingHandle = threadId.slice("linq:pending:".length);
    if (!pendingHandle) throw new Error(`Invalid Linq thread ID: ${threadId}`);
    return { chatId: "", pendingHandle, isGroup: false };
  }
  if (kind === "group" || kind === "dm") return { chatId, isGroup: kind === "group" };
  if (kind !== undefined) throw new Error(`Invalid Linq thread ID: ${threadId}`);
  return { chatId };
}
