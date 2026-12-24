import type { AppTriggerProvider } from "@rakazo/adapter-kit";
import { GmailTriggerProvider, gmailTriggerConfigFromEnv } from "./gmail/gmail-trigger.js";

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
  env: Parameters<typeof gmailTriggerConfigFromEnv>[0],
): AppTriggerRegistry {
  const registry = new AppTriggerRegistry();
  const gmail = gmailTriggerConfigFromEnv(env);
  if (gmail) registry.register(new GmailTriggerProvider(gmail));
  return registry;
}
