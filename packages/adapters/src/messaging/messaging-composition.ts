import type { MessagingSurface, SecretStore } from "@autobots/adapter-kit";
import type { PrismaClient } from "@autobots/db";
import { SlackInstallProvider } from "../providers/messaging/slack/slack-install-provider.js";
import type { SecretCleanupDeps } from "../secrets/secret-cleanup.js";
import { InstalledMessagingSurface } from "./installed-messaging-surface.js";
import { MessagingInstallations } from "./messaging-installations.js";

export function installedMessaging(
  prisma: PrismaClient,
  secrets: SecretStore,
  config: {
    slackClientId?: string;
    slackClientSecret?: string;
    slackSigningSecret?: string;
    apiUrl?: string;
  },
  fallback: MessagingSurface | undefined,
  cleanupJobs: SecretCleanupDeps["jobs"],
): { messaging: MessagingSurface | undefined; installations: MessagingInstallations | undefined } {
  if (
    (config.slackClientId || config.slackClientSecret) &&
    (!config.slackClientId ||
      !config.slackClientSecret ||
      !config.slackSigningSecret ||
      !config.apiUrl)
  )
    throw new Error(
      "Slack workspace installs require client ID, client secret, signing secret and API_URL",
    );
  if (
    !config.slackClientId ||
    !config.slackClientSecret ||
    !config.slackSigningSecret ||
    !config.apiUrl
  )
    return { messaging: fallback, installations: undefined };
  const provider = new SlackInstallProvider({
    clientId: config.slackClientId,
    clientSecret: config.slackClientSecret,
    signingSecret: config.slackSigningSecret,
    redirectUri: new URL("/api/v1/messaging/install/slack/callback", config.apiUrl).toString(),
  });
  const installations = new MessagingInstallations(prisma, secrets, provider, cleanupJobs);
  return {
    messaging: new InstalledMessagingSurface(installations, provider, fallback),
    installations,
  };
}
