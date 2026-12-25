import type {
  MessagingChannelMembership,
  MessagingInstallationsStatus,
  MessagingStatus,
} from "@rakazo/contracts";

const PROVIDER_NAMES: Record<string, string> = {
  sendblue: "iMessage",
  linq: "iMessage",
  "linq-whatsapp": "WhatsApp",
  slack: "Slack",
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  lark: "Feishu",
  photon: "iMessage (Photon)",
  teams: "Microsoft Teams",
};

/** User-facing name of a messaging provider (falls back to the raw id). */
export function messagingProviderName(provider: string): string {
  // Extra named Telegram bots mount as "telegram-<name>".
  const telegramBot = /^telegram-(.+)$/.exec(provider)?.[1];
  if (telegramBot) return `Telegram (${telegramBot})`;
  // Extra named Photon projects mount as "photon-<name>".
  const photonProject = /^photon-(.+)$/.exec(provider)?.[1];
  if (photonProject) return `iMessage (${photonProject})`;
  return Object.hasOwn(PROVIDER_NAMES, provider)
    ? (PROVIDER_NAMES[provider] ?? provider)
    : provider;
}

/** A chat app one of the person's bots answers: their own link, or a workspace's channels. */
export type BotChatConnection = { botId: string; provider: string; replyOnly?: boolean };

/** Only a linked direct conversation can receive a personal routine's replies. */
export function routineMessagingApp(
  botId: string,
  identities: readonly BotChatConnection[] | undefined,
) {
  const identity = identities?.find((link) => link.botId === botId && !link.replyOnly);
  return identity && messagingProviderName(identity.provider);
}

/**
 * Every chat app the person's bots answer, from the messaging status and the Space's workspaces.
 * A link to an app now reached only through workspaces, made without one, no longer receives.
 */
export function chatConnections(
  status:
    | {
        identities: readonly (BotChatConnection & { workspaceSpaceId?: string })[];
        channelBots?: readonly BotChatConnection[];
        workspaceProviders?: readonly string[];
      }
    | undefined,
  installations: readonly BotChatConnection[] = [],
): BotChatConnection[] {
  const retired = status?.workspaceProviders ?? [];
  return [
    ...(status?.identities ?? []).filter(
      (identity) => identity.workspaceSpaceId || !retired.includes(identity.provider),
    ),
    ...installations,
    ...(status?.channelBots ?? []),
  ];
}

/**
 * The chat apps whose messages can start a bot's routines: those connected to that bot that this
 * server still receives, one per name, since two lines of one app would offer the same choice.
 */
export function botChatApps(
  botId: string,
  connections: readonly BotChatConnection[],
  receiving: readonly string[],
): string[] {
  const names = new Set<string>();
  const apps: string[] = [];
  for (const connection of connections) {
    const name = messagingProviderName(connection.provider);
    if (connection.botId !== botId || !receiving.includes(connection.provider)) continue;
    if (names.has(name)) continue;
    names.add(name);
    apps.push(connection.provider);
  }
  return apps;
}

/** Whether a provider id belongs to Telegram (including named extra bots like `telegram-work`). */
export function isTelegramProvider(provider: string): boolean {
  return provider === "telegram" || provider.startsWith("telegram-");
}

const E164_LINK_PATTERN = /^\+[1-9]\d{6,14}$/;

function normalizeLinkPhone(address: string): string | null {
  const normalized = address.trim().replace(/[\s()-]/g, "");
  return E164_LINK_PATTERN.test(normalized) ? normalized : null;
}

/**
 * A link that opens the chat app with the code ready to send, when the app supports one.
 * Telegram passes `start` to the bot as "/start <code>" when the person taps Start;
 * WhatsApp and iMessage/SMS prefill the code as the message body so the person only taps Send.
 */
export function messagingLinkUrl(provider: string, address: string, code: string): string | null {
  const trimmedCode = code.trim();
  if (!trimmedCode) return null;
  if (isTelegramProvider(provider)) {
    const username = /^@([a-zA-Z][a-zA-Z0-9_]{4,31})$/.exec(address)?.[1];
    return username
      ? `https://t.me/${username}?start=${trimmedCode.replace(/[^A-Za-z0-9]/g, "")}`
      : null;
  }
  if (provider === "whatsapp" || provider === "linq-whatsapp") {
    const phone = normalizeLinkPhone(address);
    return phone ? `https://wa.me/${phone.slice(1)}?text=${encodeURIComponent(trimmedCode)}` : null;
  }
  if (
    provider === "linq" ||
    provider === "sendblue" ||
    provider === "photon" ||
    provider.startsWith("photon-")
  ) {
    const phone = normalizeLinkPhone(address);
    // `?&body=` satisfies both standard query parsers (Android/RFC 5724) and Apple's `&body=` parser.
    return phone ? `sms:${phone}?&body=${encodeURIComponent(trimmedCode)}` : null;
  }
  return null;
}

/** The provider among `providers` a user names by its id or its name ("Slack"); null for none. */
export function messagingProviderNamed(name: string, providers: readonly string[]): string | null {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return null;
  return (
    providers.find(
      (provider) =>
        provider.toLowerCase() === wanted ||
        messagingProviderName(provider).toLowerCase() === wanted,
    ) ?? null
  );
}

/** Whether a catalog app shares its name with one of the chat apps people can connect here. */
export function isAvailableChatApp(
  app: { name: string; slug: string },
  chatApps: readonly string[],
): boolean {
  const appNames = new Set(
    chatApps.flatMap((provider) => {
      // A named extra line mounts as "<id>-<name>" and is still that app, unless the full id is its own provider.
      const base = Object.hasOwn(PROVIDER_NAMES, provider)
        ? provider
        : Object.keys(PROVIDER_NAMES).find((id) => provider.startsWith(`${id}-`));
      return [provider, base ?? provider].flatMap((id) => [
        id.toLowerCase(),
        messagingProviderName(id).toLowerCase(),
      ]);
    }),
  );
  return [app.name, app.slug].some((name) => appNames.has(name.trim().toLowerCase()));
}

const RECOGNIZED_TRANSPORTS = new Set(["iMessage", "SMS", "RCS"]);

/** Per-message provider label, narrowed to a recognized transport when available. */
export function messagingProviderLabel(provider: string, transport?: string): string {
  if (transport && RECOGNIZED_TRANSPORTS.has(transport)) {
    return transport;
  }
  return messagingProviderName(provider);
}

/** One connection option per app; workspace authorization replaces Slack's code setup. */
export function messagingConnectOptions(
  providers: readonly string[],
  slackInstallAvailable: boolean,
) {
  const available = new Set(providers);
  if (slackInstallAvailable) available.add("slack");
  return [...available].map((provider) => ({
    provider,
    method:
      provider === "slack" && slackInstallAvailable ? ("install" as const) : ("link" as const),
  }));
}

/** The chat apps a person can connect on this deployment, by provider id. */
export function availableChatApps(
  providers: readonly string[],
  installAvailable: boolean,
): string[] {
  return messagingConnectOptions(providers, installAvailable).map(({ provider }) => provider);
}

/**
 * The chat-app list in messaging settings: apps set up by a workspace install, with their
 * saved workspaces, then one row per app linked with a code, then linked accounts on apps
 * no longer offered.
 */
export function messagingChatApps<Identity extends { provider: string }>(input: {
  providers: readonly string[];
  installAvailable: boolean;
  installations: readonly { provider: string }[];
  identities: readonly Identity[];
}) {
  const options = messagingConnectOptions(input.providers, input.installAvailable);
  const installable = options
    .filter(({ method }) => method === "install")
    .map(({ provider }) => provider);
  // An app with saved workspaces is listed with them, even when it also links with a code.
  const installProviders = [
    ...new Set([...installable, ...input.installations.map(({ provider }) => provider)]),
  ];
  const linkProviders = options
    .filter(({ method, provider }) => method === "link" && !installProviders.includes(provider))
    .map(({ provider }) => provider);
  return {
    installable,
    installProviders,
    linkProviders,
    otherIdentities: input.identities.filter(
      ({ provider }) => !installProviders.includes(provider) && !linkProviders.includes(provider),
    ),
  };
}

export function messagingSettingsApps(
  status: MessagingStatus | null | undefined,
  installations: MessagingInstallationsStatus,
  providers: readonly string[],
) {
  const identities = status?.identities ?? [];
  const slackInstallations = installations.installations.filter(
    (installation) => installation.provider === "slack",
  );
  const { installable, installProviders, linkProviders, otherIdentities } = messagingChatApps({
    providers,
    installAvailable: installations.available,
    installations: slackInstallations,
    identities,
  });
  return {
    identities,
    slackInstallations,
    linkProviders,
    otherIdentities,
    slackInstall: installable.includes("slack"),
    showSlack: installProviders.includes("slack"),
    // The server allows one chat app per bot.
    linkedBots: new Map(identities.map((identity) => [identity.botId, identity.provider])),
    identitiesOf: (provider: string) =>
      identities.filter((identity) => identity.provider === provider),
    memberLink: Boolean(installations.personalLinkAvailable && status?.providers.includes("slack")),
  };
}

/** A joined group needs its agent name only when several identities could belong to it. */
export function messagingChannelLabels(status: MessagingStatus | null | undefined) {
  const agents = new Map(status?.identities.map((identity) => [identity.id, identity.botName]));
  return (channel: MessagingChannelMembership) =>
    [
      messagingProviderName(channel.provider),
      agents.size > 1 ? agents.get(channel.identityId) : undefined,
    ]
      .filter(Boolean)
      .join(", ");
}
