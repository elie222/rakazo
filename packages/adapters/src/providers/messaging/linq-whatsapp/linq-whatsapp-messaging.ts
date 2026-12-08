import type { MessagingOutbound } from "@rakazo/adapter-kit";
import { z } from "zod";
import type { MessagingPlatform } from "../../../messaging/chat-sdk-surface.js";
import type { DeploymentMessagingProviderCodec } from "../../../messaging/deployment-messaging-settings.js";
import type { MessagingMountContext } from "../../../messaging/messaging-platform-descriptor.js";
import { defineMessagingPlatform } from "../../../messaging/messaging-platform-descriptor.js";
import {
  isPermanentLinqWhatsAppSendError,
  LINQ_WHATSAPP_TEXT_LIMIT,
  LINQ_WHATSAPP_WINDOW_MS,
  LinqWhatsAppAdapter,
  linqWhatsAppSentAt,
} from "./linq-whatsapp-adapter.js";
import {
  isWhatsAppRecipientEligible,
  normalizeWhatsAppE164,
  parseWhatsAppAllowedMarkets,
  parseWhatsAppAllowedRecipients,
} from "./linq-whatsapp-eligibility.js";
import { parseLinqWhatsAppStatuses } from "./linq-whatsapp-webhook.js";

interface LinqWhatsAppConnectionConfig {
  provider: "linq-whatsapp";
  enabled: boolean;
  apiKey: string;
  signingSecret: string;
  previousSigningSecret?: string | undefined;
  phoneNumber: string;
  allowedMarkets: string[];
  allowedRecipients?: string[] | undefined;
  baseUrl?: string | undefined;
}

const LinqWhatsAppConnectionConfigSchema = z.object({
  provider: z.literal("linq-whatsapp"),
  enabled: z.boolean().default(true),
  apiKey: z.string().trim().min(1).max(16_384),
  signingSecret: z.string().trim().min(1).max(16_384),
  previousSigningSecret: z.string().trim().min(1).max(16_384).optional(),
  phoneNumber: z
    .string()
    .trim()
    .transform((value, ctx) => {
      const normalized = normalizeWhatsAppE164(value);
      if (!normalized) {
        ctx.addIssue({ code: "custom", message: "phoneNumber must be E.164" });
        return z.NEVER;
      }
      return normalized;
    }),
  allowedMarkets: z.union([z.string(), z.array(z.string())]).transform((value, ctx) => {
    try {
      return parseWhatsAppAllowedMarkets(value);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "Invalid allowedMarkets",
      });
      return z.NEVER;
    }
  }),
  allowedRecipients: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((value, ctx) => {
      if (value === undefined) return undefined;
      try {
        return parseWhatsAppAllowedRecipients(value);
      } catch (error) {
        ctx.addIssue({
          code: "custom",
          message: error instanceof Error ? error.message : "Invalid allowedRecipients",
        });
        return z.NEVER;
      }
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

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Splits plain text into verbatim chunks within `limit` UTF-16 code units without breaking emoji. */
function splitLinqWhatsAppReply(body: string): string[] {
  if (!body.trim()) return [];
  if (body.length <= LINQ_WHATSAPP_TEXT_LIMIT) return [body];
  const parts: string[] = [];
  let remaining = body;
  while (remaining.length > LINQ_WHATSAPP_TEXT_LIMIT) {
    const window = remaining.slice(0, LINQ_WHATSAPP_TEXT_LIMIT);
    let cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"));
    if (cut < Math.floor(LINQ_WHATSAPP_TEXT_LIMIT * 0.5)) {
      const space = window.lastIndexOf(" ");
      if (space >= Math.floor(LINQ_WHATSAPP_TEXT_LIMIT * 0.5)) cut = space;
    }
    if (cut <= 0) {
      // Fall back to the last complete grapheme boundary fitting within the UTF-16 limit.
      let len = 0;
      for (const { segment } of graphemes.segment(remaining)) {
        if (len + segment.length > LINQ_WHATSAPP_TEXT_LIMIT) break;
        len += segment.length;
      }
      cut = len > 0 ? len : LINQ_WHATSAPP_TEXT_LIMIT;
      parts.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut);
      continue;
    }
    const separator = remaining.startsWith("\n\n", cut) ? 2 : 1;
    parts.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut + separator);
  }
  if (remaining.length > 0) parts.push(remaining);
  return parts;
}

export const linqWhatsappOutbound: MessagingOutbound = {
  markdown: false,
  split: splitLinqWhatsAppReply,
  windowMs: LINQ_WHATSAPP_WINDOW_MS,
};

/**
 * Deployment-owned encrypted Linq WhatsApp connection stored independently from `linq` texting in
 * `integration_provider_configs`, so WhatsApp can be paused or rolled back without disrupting SMS/iMessage.
 */
export const linqWhatsappDeploymentCodec: DeploymentMessagingProviderCodec<LinqWhatsAppConnectionConfig> =
  {
    provider: "linq-whatsapp",
    parse: (raw) => LinqWhatsAppConnectionConfigSchema.parse(raw),
    summarize: (config) => ({
      provider: config.provider,
      enabled: config.enabled,
      address: config.phoneNumber,
      details: {
        allowedMarkets: config.allowedMarkets,
        ...(config.allowedRecipients
          ? { allowedRecipientCount: config.allowedRecipients.length }
          : {}),
      },
    }),
    mount: (config, context) => createLinqWhatsAppPlatform(config, context),
  };

export const linqWhatsappMessaging = defineMessagingPlatform({
  env: {
    linqWhatsappApiKey: { name: "LINQ_WHATSAPP_API_KEY", required: true },
    linqWhatsappSigningSecret: { name: "LINQ_WHATSAPP_SIGNING_SECRET", required: true },
    linqWhatsappPhoneNumber: { name: "LINQ_WHATSAPP_PHONE_NUMBER", required: true },
    linqWhatsappAllowedMarkets: { name: "LINQ_WHATSAPP_ALLOWED_MARKETS", required: true },
    linqWhatsappAllowedRecipients: { name: "LINQ_WHATSAPP_ALLOWED_RECIPIENTS" },
    linqWhatsappPreviousSigningSecret: { name: "LINQ_WHATSAPP_PREVIOUS_SIGNING_SECRET" },
    linqWhatsappApiUrl: { name: "LINQ_WHATSAPP_API_URL" },
  },
  mount(env, options) {
    const phoneNumber = normalizeWhatsAppE164(env.linqWhatsappPhoneNumber);
    if (!phoneNumber) {
      throw new Error("LINQ_WHATSAPP_PHONE_NUMBER must be a valid E.164 phone number");
    }
    const allowedMarkets = parseWhatsAppAllowedMarkets(env.linqWhatsappAllowedMarkets);
    const allowedRecipients =
      env.linqWhatsappAllowedRecipients !== undefined
        ? parseWhatsAppAllowedRecipients(env.linqWhatsappAllowedRecipients)
        : undefined;
    return createLinqWhatsAppPlatform(
      {
        apiKey: env.linqWhatsappApiKey,
        signingSecret: env.linqWhatsappSigningSecret,
        previousSigningSecret: env.linqWhatsappPreviousSigningSecret,
        phoneNumber,
        allowedMarkets,
        allowedRecipients,
        baseUrl: env.linqWhatsappApiUrl,
      },
      options,
    );
  },
});

/** Builds a Linq WhatsApp MessagingPlatform from either env or encrypted deployment settings. */
export function createLinqWhatsAppPlatform(
  config: Omit<LinqWhatsAppConnectionConfig, "provider" | "enabled">,
  options: MessagingMountContext = {},
): MessagingPlatform {
  const phoneNumber = normalizeWhatsAppE164(config.phoneNumber);
  if (!phoneNumber) {
    throw new Error("Linq WhatsApp phoneNumber must be a valid E.164 phone number");
  }
  const baseUrl = options.linqWhatsappTransport?.baseURL ?? config.baseUrl;
  if (baseUrl !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new Error("Linq WhatsApp baseUrl must be a valid https:// URL");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("Linq WhatsApp baseUrl must use https://");
    }
  }
  const allowedMarkets = new Set(parseWhatsAppAllowedMarkets(config.allowedMarkets));
  const allowedRecipients =
    config.allowedRecipients !== undefined
      ? new Set(parseWhatsAppAllowedRecipients(config.allowedRecipients))
      : undefined;
  const signingSecrets = [config.signingSecret, config.previousSigningSecret].filter(
    (secret): secret is string => Boolean(secret),
  );
  const adapter = new LinqWhatsAppAdapter({
    apiKey: config.apiKey,
    signingSecrets,
    phoneNumber,
    allowedMarkets,
    allowedRecipients,
    baseUrl,
    fetch: options.linqWhatsappTransport?.fetch,
  });

  return {
    provider: "linq-whatsapp",
    address: phoneNumber,
    outbound: linqWhatsappOutbound,
    capabilities: { direct: true, groups: false, receipt: null, replyOnly: true },
    adapter,
    postOnce: async (threadId, message, idempotencyKey) => {
      const sent = await adapter.postOnce(threadId, message, idempotencyKey);
      return { id: sent.id };
    },
    peekStatuses: (payload) => parseLinqWhatsAppStatuses(payload, phoneNumber),
    isPermanentSendError: isPermanentLinqWhatsAppSendError,
    sentAt: linqWhatsAppSentAt,
    isOutboundAllowed: ({ address }) =>
      isWhatsAppRecipientEligible({
        customer: address,
        customerKind: "phone_number",
        allowedMarkets,
        allowedRecipients,
      }),
  };
}
