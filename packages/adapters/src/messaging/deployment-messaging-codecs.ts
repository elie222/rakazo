import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { z } from "zod";
import { larkMessaging } from "../providers/messaging/lark/lark-messaging.js";
import { linqDeploymentCodec } from "../providers/messaging/linq/linq-messaging.js";
import { linqWhatsappDeploymentCodec } from "../providers/messaging/linq-whatsapp/linq-whatsapp-messaging.js";
import { sendblueMessaging } from "../providers/messaging/sendblue/sendblue-messaging.js";
import { slackMessaging } from "../providers/messaging/slack/slack-messaging.js";
import { teamsMessaging } from "../providers/messaging/teams/teams-messaging.js";
import { telegramMessaging } from "../providers/messaging/telegram/telegram-messaging.js";
import { whatsappMessaging } from "../providers/messaging/whatsapp/whatsapp-messaging.js";
import type { DeploymentMessagingProviderCodec } from "./deployment-messaging-settings.js";

const secretString = z.string().trim().min(1).max(16_384);
const optionalSecretString = z
  .string()
  .trim()
  .max(16_384)
  .transform((value) => (value.length > 0 ? value : undefined))
  .optional();

const TelegramDeploymentSchema = z.object({
  provider: z.literal("telegram"),
  enabled: z.boolean().default(true),
  botToken: secretString,
  webhookSecret: secretString,
  groups: z.boolean().optional(),
});

const SlackDeploymentSchema = z.object({
  provider: z.literal("slack"),
  enabled: z.boolean().default(true),
  botToken: secretString,
  signingSecret: secretString,
});

const TeamsDeploymentSchema = z.object({
  provider: z.literal("teams"),
  enabled: z.boolean().default(true),
  appId: secretString,
  appPassword: secretString,
  appTenantId: secretString,
});

const WhatsAppDeploymentSchema = z.object({
  provider: z.literal("whatsapp"),
  enabled: z.boolean().default(true),
  accessToken: secretString,
  phoneNumberId: secretString,
  appSecret: secretString,
  verifyToken: secretString,
  botUsername: optionalSecretString,
});

const LarkDeploymentSchema = z.object({
  provider: z.literal("lark"),
  enabled: z.boolean().default(true),
  appId: secretString,
  appSecret: secretString,
  verificationToken: secretString,
  encryptKey: optionalSecretString,
  domain: z.enum(["feishu", "lark"]).optional(),
});

const SendblueDeploymentSchema = z.object({
  provider: z.literal("sendblue"),
  enabled: z.boolean().default(true),
  apiKeyId: secretString,
  apiSecret: secretString,
  signingSecret: secretString,
  phoneNumber: secretString,
});

const telegramDeploymentCodec: DeploymentMessagingProviderCodec<
  z.infer<typeof TelegramDeploymentSchema>
> = {
  provider: "telegram",
  parse: (raw) => TelegramDeploymentSchema.parse(raw),
  summarize: (config) => ({
    provider: config.provider,
    enabled: config.enabled,
    ...(config.groups === false ? { details: { groups: false } } : {}),
  }),
  mount: (config, context) =>
    telegramMessaging.mount(
      {
        telegramBotToken: config.botToken,
        telegramWebhookSecret: config.webhookSecret,
        telegramGroups: config.groups === false ? "off" : "on",
        telegramBots: [],
      },
      context,
    ),
};

const slackDeploymentCodec: DeploymentMessagingProviderCodec<
  z.infer<typeof SlackDeploymentSchema>
> = {
  provider: "slack",
  parse: (raw) => SlackDeploymentSchema.parse(raw),
  summarize: (config) => ({
    provider: config.provider,
    enabled: config.enabled,
  }),
  mount: (config, context) =>
    slackMessaging.mount(
      {
        slackBotToken: config.botToken,
        slackSigningSecret: config.signingSecret,
      },
      context,
    ),
};

const teamsDeploymentCodec: DeploymentMessagingProviderCodec<
  z.infer<typeof TeamsDeploymentSchema>
> = {
  provider: "teams",
  parse: (raw) => TeamsDeploymentSchema.parse(raw),
  summarize: (config) => ({
    provider: config.provider,
    enabled: config.enabled,
  }),
  mount: (config, context) =>
    teamsMessaging.mount(
      {
        teamsAppId: config.appId,
        teamsAppPassword: config.appPassword,
        teamsAppTenantId: config.appTenantId,
      },
      context,
    ),
};

const whatsappDeploymentCodec: DeploymentMessagingProviderCodec<
  z.infer<typeof WhatsAppDeploymentSchema>
> = {
  provider: "whatsapp",
  parse: (raw) => WhatsAppDeploymentSchema.parse(raw),
  summarize: (config) => ({
    provider: config.provider,
    enabled: config.enabled,
  }),
  mount: (config, context) =>
    whatsappMessaging.mount(
      {
        whatsappAccessToken: config.accessToken,
        whatsappPhoneNumberId: config.phoneNumberId,
        whatsappAppSecret: config.appSecret,
        whatsappVerifyToken: config.verifyToken,
        whatsappBotUsername: config.botUsername,
        whatsappApiUrl: undefined,
        whatsappMediaMaxBytes: ATTACHMENT_MAX_BYTES,
      },
      context,
    ),
};

const larkDeploymentCodec: DeploymentMessagingProviderCodec<z.infer<typeof LarkDeploymentSchema>> =
  {
    provider: "lark",
    parse: (raw) => LarkDeploymentSchema.parse(raw),
    summarize: (config) => ({
      provider: config.provider,
      enabled: config.enabled,
      ...(config.domain ? { details: { domain: config.domain } } : {}),
    }),
    mount: (config, context) =>
      larkMessaging.mount(
        {
          larkAppId: config.appId,
          larkAppSecret: config.appSecret,
          larkVerificationToken: config.verificationToken,
          larkEncryptKey: config.encryptKey,
          larkDomain: config.domain,
        },
        context,
      ),
  };

const sendblueDeploymentCodec: DeploymentMessagingProviderCodec<
  z.infer<typeof SendblueDeploymentSchema>
> = {
  provider: "sendblue",
  parse: (raw) => SendblueDeploymentSchema.parse(raw),
  summarize: (config) => ({
    provider: config.provider,
    enabled: config.enabled,
    address: config.phoneNumber,
  }),
  mount: (config, context) =>
    sendblueMessaging.mount(
      {
        sendblueApiKeyId: config.apiKeyId,
        sendblueApiSecret: config.apiSecret,
        sendblueSigningSecret: config.signingSecret,
        sendbluePhoneNumber: config.phoneNumber,
      },
      context,
    ),
};

function registerCodec<TConfig extends { provider: string; enabled: boolean }>(
  codec: DeploymentMessagingProviderCodec<TConfig>,
): DeploymentMessagingProviderCodec {
  return {
    provider: codec.provider,
    parse: (raw) => codec.parse(raw),
    summarize: (config) => codec.summarize(codec.parse(config)),
    mount: (config, context) => codec.mount(codec.parse(config), context),
  };
}

/** All deployment-configurable messaging provider codecs stored in `integration_provider_configs`. */
export const deploymentMessagingCodecs: readonly DeploymentMessagingProviderCodec[] = [
  registerCodec(slackDeploymentCodec),
  registerCodec(teamsDeploymentCodec),
  registerCodec(telegramDeploymentCodec),
  registerCodec(linqWhatsappDeploymentCodec),
  registerCodec(whatsappDeploymentCodec),
  registerCodec(linqDeploymentCodec),
  registerCodec(sendblueDeploymentCodec),
  registerCodec(larkDeploymentCodec),
];
