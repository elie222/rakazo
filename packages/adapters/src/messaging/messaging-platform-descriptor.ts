import type { HttpInstance } from "@larksuiteoapi/node-sdk";
import type { MessagingSurface } from "@rakazo/adapter-kit";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { ClientOptions as SendblueClientOptions } from "sendblue";
import type { MessagingPlatform } from "./chat-sdk-surface.js";

/** A setting read from one environment variable, trimmed, with a blank one unset. */
export interface MessagingEnvVariable {
  name: string;
  /** Without it the platform's default mount stays off. */
  required?: boolean;
}

/** A setting gathered from several variables, such as every `TELEGRAM_BOT_TOKEN_<NAME>`. */
export interface MessagingEnvReader<T> {
  read(source: Record<string, string | undefined>): T;
}

export type MessagingEnvBinding = MessagingEnvVariable | MessagingEnvReader<unknown>;

export type MessagingEnvBindings = Record<string, MessagingEnvBinding>;

/** The values a platform's bindings produce; required variables are present when it mounts. */
export type MessagingEnvValues<E extends MessagingEnvBindings> = {
  [K in keyof E]: E[K] extends MessagingEnvReader<infer T>
    ? T
    : E[K] extends { required: true }
      ? string
      : string | undefined;
};

export interface MessagingMountOptions {
  /** True only in the one process that registers the inbound sink. */
  pollInboundMessages?: boolean;
  /** Test seam: point the Sendblue SDK at an emulator. */
  sendblueTransport?: Pick<SendblueClientOptions, "baseURL" | "fetch">;
  /** Test seam: replace only the official Lark SDK HTTP boundary. */
  larkTransport?: HttpInstance;
  /** Test seam: point the Linq SDK at an emulator or fake fetch. */
  linqTransport?: { baseURL?: string; fetch?: typeof globalThis.fetch };
  /** Test seam: point the Linq WhatsApp Beta client at an emulator or fake fetch. */
  linqWhatsappTransport?: { baseURL?: string; fetch?: typeof globalThis.fetch };
}

export interface MessagingMountContext extends MessagingMountOptions {
  /** The origin vendors that push delivery status call back to. */
  inboundOrigin?: string | undefined;
}

/** One messaging platform: the settings it reads and how it mounts. */
export interface MessagingPlatformDefinition<
  E extends MessagingEnvBindings = MessagingEnvBindings,
> {
  env: E;
  /** The deployment's own mount, called once every required setting is present. */
  mount(values: MessagingEnvValues<E>, context: MessagingMountContext): MessagingPlatform;
  /** Extra mounts configured under named settings, whether or not the default one mounted. */
  named?(
    values: MessagingEnvValues<E>,
    context: MessagingMountContext & { defaultMounted: boolean },
  ): MessagingPlatform[];
}

export function defineMessagingPlatform<const E extends MessagingEnvBindings>(
  definition: MessagingPlatformDefinition<E>,
): MessagingPlatformDefinition<E> {
  return definition;
}

/** Bounds one vendor send so a hung request cannot stall the sequential outbox drain. */
export const MESSAGING_SEND_TIMEOUT_MS = 10_000;

export function arrayField(
  record: Record<string, unknown> | null | undefined,
  key: string,
): unknown[] {
  const value = record?.[key];
  return Array.isArray(value) ? value : [];
}

export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value ? value : undefined;
}

/** Shuts down a cache of mounted messaging surfaces and their optional fallback surface. */
export async function shutdownCachedMessagingSurfaces(
  cached: Map<string, { surface: Pick<MessagingSurface, "shutdown"> }>,
  label: string,
  fallback?: Pick<MessagingSurface, "shutdown">,
): Promise<void> {
  const surfaces = [...cached.values()].map((entry) => entry.surface);
  cached.clear();
  await Promise.all(surfaces.map((surface) => bestEffort(label, surface.shutdown?.())));
  await fallback?.shutdown?.();
}

/** Reads `<PREFIX><NAME>` env entries, returning them sorted by lowercased `name`. */
export function readNamedEnvEntries<T extends { name: string }>(
  env: Record<string, string | undefined>,
  primaryPattern: RegExp,
  parse: (suffix: string, primaryValue: string) => Omit<T, "name"> | undefined,
): T[] {
  const entries: T[] = [];
  for (const [key, value] of Object.entries(env)) {
    const suffix = primaryPattern.exec(key)?.[1];
    if (!suffix) continue;
    const primary = value?.trim();
    if (!primary) continue;
    const parsed = parse(suffix, primary);
    if (!parsed) continue;
    entries.push({ ...parsed, name: suffix.toLowerCase() } as T);
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

/** Mounts extra named platforms while skipping any entry reusing an already-mounted key. */
export function mountNamedPlatforms<T extends { name: string }>(options: {
  prefix: string;
  defaultMounted: boolean;
  defaultKey?: string;
  entries: readonly T[] | undefined;
  keyOf: (entry: T) => string;
  duplicateWarning: string;
  mount: (provider: string, entry: T) => MessagingPlatform;
}): MessagingPlatform[] {
  const seen = new Set<string>();
  if (options.defaultMounted && options.defaultKey) seen.add(options.defaultKey);
  const platforms: MessagingPlatform[] = [];
  for (const entry of options.entries ?? []) {
    const provider = `${options.prefix}-${entry.name}`;
    const key = options.keyOf(entry);
    if (seen.has(key)) {
      getLogger().warn(options.duplicateWarning, { provider });
      continue;
    }
    seen.add(key);
    platforms.push(options.mount(provider, entry));
  }
  return platforms;
}
