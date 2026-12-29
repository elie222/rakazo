import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type {
  AdapterContext,
  RealtimeFanout,
  SecretContext,
  SecretPutOptions,
  SecretStore,
} from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import type { InfisicalSecretStoreOptions } from "../providers/secret-store/infisical/infisical-secret-store.js";
import {
  INFISICAL_REF_PREFIX,
  InfisicalSecretStore,
} from "../providers/secret-store/infisical/infisical-secret-store.js";
import { SecretChanges } from "./secret-changes.js";
import { EncryptedSecretStore } from "./secrets.js";

export function secretStoreOptionsFromEnv(
  source: NodeJS.ProcessEnv,
): InfisicalSecretStoreOptions | undefined {
  const provider = source.SECRET_STORE?.trim() || "encrypted";
  if (provider === "encrypted") return undefined;
  if (provider !== "infisical") throw new Error("Unsupported SECRET_STORE");
  const required = (name: string) => {
    const value = source[name]?.trim();
    if (!value) throw new Error(`Missing ${name}`);
    return value;
  };
  const baseUrl = required("INFISICAL_URL");
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("Invalid INFISICAL_URL");
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Invalid INFISICAL_URL");
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(url.hostname);
  if (url.protocol === "http:" && !loopback && source.INFISICAL_ALLOW_INSECURE_HTTP !== "true")
    throw new Error("INFISICAL_URL requires HTTPS or INFISICAL_ALLOW_INSECURE_HTTP=true");
  const folder = required("INFISICAL_FOLDER");
  if (!folder.startsWith("/")) throw new Error("INFISICAL_FOLDER must start with /");
  return {
    baseUrl,
    clientId: required("INFISICAL_CLIENT_ID"),
    clientSecret: required("INFISICAL_CLIENT_SECRET"),
    projectId: required("INFISICAL_PROJECT_ID"),
    environment: required("INFISICAL_ENVIRONMENT"),
    folder,
  };
}

const heldNotifications = new AsyncLocalStorage<Array<() => Promise<void>>>();

/** Encrypted refs are the full ciphertext, so a large secret's ref cannot ride
 * in a PostgreSQL NOTIFY payload (7,900-byte envelope limit). Cross-process
 * notifications therefore carry a fixed-size digest of the ref; receivers map
 * it back to a ref they have already seen. Short refs are still included so
 * older processes keep working during a rolling deploy. */
const MAX_INLINE_REF_LENGTH = 512;
const MAX_KNOWN_REFS = 1024;

function refDigest(ref: string): string {
  return createHash("sha256").update(ref).digest("hex");
}

/** Sends change notifications from writes inside `work` once it settles. A write
 * inside a database transaction would otherwise wait on a second pooled
 * connection to notify while its own transaction holds the first. */
export async function holdSecretNotifications<T>(work: () => Promise<T>): Promise<T> {
  const held: Array<() => Promise<void>> = [];
  try {
    return await heldNotifications.run(held, work);
  } finally {
    for (const notify of held) await notify();
  }
}

/** Routing is private to the store; consumers only see opaque refs. */
export class ComposedSecretStore extends SecretChanges implements SecretStore {
  private readonly origin = randomUUID();
  private closed = false;
  private starting?: Promise<void>;
  private unsubscribe?: () => Promise<void>;
  private readonly subscriptions: Array<() => void> = [];
  private readonly knownRefs = new Map<string, string>();
  constructor(
    private readonly encrypted: SecretStore,
    private readonly remote?: InfisicalSecretStore,
    private readonly realtime?: RealtimeFanout,
  ) {
    super();
    for (const store of remote ? [encrypted, remote] : [encrypted])
      this.subscriptions.push(
        store.onChange((ref) => {
          this.remember(ref);
          this.changed(ref);
        }),
      );
  }
  describe() {
    return (this.remote ?? this.encrypted).describe();
  }
  start(): Promise<void> {
    if (!this.starting) {
      const starting = this.startOnce().catch((error: unknown) => {
        if (this.starting === starting) this.starting = undefined;
        throw error;
      });
      this.starting = starting;
    }
    return this.starting;
  }
  private async startOnce(): Promise<void> {
    await this.encrypted.start();
    await this.remote?.start();
    if (this.closed) return;
    if (this.realtime)
      this.unsubscribe = await this.realtime.subscribe("secret-store-change", (payload) => {
        try {
          const event = JSON.parse(payload);
          if (event.origin === this.origin) return;
          const ref =
            typeof event.ref === "string"
              ? event.ref
              : typeof event.refDigest === "string"
                ? this.knownRefs.get(event.refDigest)
                : undefined;
          // An unknown digest names a secret this process has not loaded, so
          // no local cache can hold it and there is nothing to invalidate.
          if (ref === undefined) return;
          if (this.remote && ref.startsWith(INFISICAL_REF_PREFIX)) this.remote.invalidate(ref);
          else this.changed(ref);
        } catch {
          /* Ignore malformed notifications. */
        }
      });
  }
  private remember(ref: string): void {
    const digest = refDigest(ref);
    this.knownRefs.delete(digest);
    this.knownRefs.set(digest, ref);
    while (this.knownRefs.size > MAX_KNOWN_REFS) {
      const oldest = this.knownRefs.keys().next().value;
      if (oldest === undefined) break;
      this.knownRefs.delete(oldest);
    }
  }
  private async publish(ref: string): Promise<void> {
    try {
      await this.realtime?.publish(
        "secret-store-change",
        JSON.stringify({
          origin: this.origin,
          refDigest: refDigest(ref),
          ...(ref.length <= MAX_INLINE_REF_LENGTH ? { ref } : {}),
        }),
      );
    } catch (error) {
      getLogger().warn(
        `Secret change notification failed: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  }
  async put(value: string, context: AdapterContext, options: SecretPutOptions = {}) {
    const record = await (options.ephemeral || !this.remote ? this.encrypted : this.remote).put(
      value,
      context,
      options,
    );
    this.remember(record.ref);
    const held = heldNotifications.getStore();
    if (held) held.push(() => this.publish(record.ref));
    else await this.publish(record.ref);
    return record;
  }
  load(ref: string, context: SecretContext): Promise<string> {
    this.remember(ref);
    return (
      ref.startsWith(INFISICAL_REF_PREFIX) && this.remote ? this.remote : this.encrypted
    ).load(ref, context);
  }
  async delete(ref: string, context: SecretContext): Promise<void> {
    this.remember(ref);
    try {
      await (ref.startsWith(INFISICAL_REF_PREFIX) && this.remote
        ? this.remote
        : this.encrypted
      ).delete(ref, context);
    } finally {
      await this.publish(ref);
    }
  }
  isRemote(ref: string): boolean {
    return Boolean(this.remote?.isRemote(ref));
  }

  redact(_value: string): string {
    return "[redacted]";
  }
  async close(): Promise<void> {
    this.closed = true;
    await this.remote?.close();
    for (const stop of this.subscriptions) stop();
    await this.starting?.catch(() => undefined);
    try {
      await this.unsubscribe?.();
    } catch {
      getLogger().warn("Secret notification shutdown failed");
    }
    this.unsubscribe = undefined;
    await this.encrypted.close();
    this.clearListeners();
  }
}

export function createSecretStore(
  encryptionKey: string,
  source: NodeJS.ProcessEnv = process.env,
  realtime?: RealtimeFanout,
): SecretStore {
  const options = secretStoreOptionsFromEnv(source);
  const encrypted = new EncryptedSecretStore(encryptionKey);
  return options || realtime
    ? new ComposedSecretStore(
        encrypted,
        options ? new InfisicalSecretStore(options) : undefined,
        realtime,
      )
    : encrypted;
}

export async function deleteSecretBestEffort(
  store: Pick<SecretStore, "delete">,
  ref: string,
  context: SecretContext,
): Promise<void> {
  try {
    await store.delete(ref, context);
  } catch {
    getLogger().warn("Secret deletion failed; retry cleanup before removing provider access");
  }
}
