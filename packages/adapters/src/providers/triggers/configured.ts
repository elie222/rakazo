import type { AppTriggerProvider } from "@rakazo/adapter-kit";
import {
  ComposioTriggerProvider,
  composioTriggerConfigFromEnv,
} from "./composio/composio-trigger.js";
import {
  GitHubAppTriggerProvider,
  githubAppTriggerConfigFromEnv,
} from "./github/github-trigger.js";
import { GmailTriggerProvider, gmailTriggerConfigFromEnv } from "./gmail/gmail-trigger.js";
import {
  PipedreamTriggerProvider,
  pipedreamTriggerConfigFromEnv,
} from "./pipedream/pipedream-trigger.js";

export type AppTriggerRuntimeEnv = Parameters<typeof pipedreamTriggerConfigFromEnv>[0] & {
  composioApiKey?: string;
};

export class AppTriggerRegistry {
  private readonly providers = new Map<string, AppTriggerProvider>();

  register(provider: AppTriggerProvider): this {
    this.providers.set(provider.describe().id, provider);
    return this;
  }

  get(providerId: string): AppTriggerProvider | undefined {
    return this.providers.get(providerId);
  }

  list(): AppTriggerProvider[] {
    return [...this.providers.values()];
  }
}

export function configuredAppTriggerRegistry(
  env: Parameters<typeof gmailTriggerConfigFromEnv>[0] &
    Parameters<typeof githubAppTriggerConfigFromEnv>[0] & {
      COMPOSIO_WEBHOOK_SECRET?: string;
      PIPEDREAM_WEBHOOK_SECRET?: string;
    },
  runtimeEnv: AppTriggerRuntimeEnv,
): AppTriggerRegistry {
  const registry = new AppTriggerRegistry();
  const gmail = gmailTriggerConfigFromEnv(env);
  if (gmail) registry.register(new GmailTriggerProvider(gmail));
  const composio = composioTriggerConfigFromEnv(
    runtimeEnv.composioApiKey,
    env.COMPOSIO_WEBHOOK_SECRET,
  );
  if (composio) registry.register(new ComposioTriggerProvider(composio));
  const pipedream = pipedreamTriggerConfigFromEnv(runtimeEnv, env.PIPEDREAM_WEBHOOK_SECRET);
  if (pipedream) registry.register(new PipedreamTriggerProvider(pipedream));
  const github = githubAppTriggerConfigFromEnv(env);
  if (github) registry.register(new GitHubAppTriggerProvider(github));
  return registry;
}
