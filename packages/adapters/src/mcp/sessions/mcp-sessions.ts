import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterContext, SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { McpOAuthEnvField } from "@rakazo/contracts";
import {
  isLocalhostOrLoopbackIp,
  mcpOAuthEnvReferences,
  resolveMcpOAuthEnv,
  resolveMcpOAuthFileTemplate,
} from "@rakazo/contracts";
import { withAbort } from "@rakazo/core";
import type { McpServer, PrismaClient, ThreadEvents } from "@rakazo/db";
import { mcpServerIn, serverSecretIn } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { sanitizeConnectorError } from "../../integrations/connector-safety.js";
import { closeMcpResource } from "../mcp-close.js";
import type { InstalledMcpBin } from "../mcp-package-installer.js";
import {
  defaultMcpPackagesRoot,
  ensureMcpPackage,
  isNpxCommand,
  parseNpxLaunch,
} from "../mcp-package-installer.js";
import type { McpServerHealthUpdate } from "../mcp-server-health.js";
import { recordMcpServerHealth } from "../mcp-server-health.js";
import { McpSession, mcpStdioRefusal } from "../mcp-transport.js";
import type { McpOAuthBroker, OAuthMaterial } from "../oauth/mcp-oauth.js";
import { McpReauthorizationRequiredError } from "../oauth/mcp-oauth-errors.js";
import { accessTokenExpiresAt, TOKEN_REFRESH_SKEW_MS } from "../oauth/mcp-oauth-material.js";
import {
  launchArgSecrets,
  looksLikeSecretValue,
  mcpBearerHeader,
  oauthMaterialSecrets,
} from "../oauth/mcp-oauth-secrets.js";
import type { RemoteTransportDependencies } from "../remote-mcp.js";
import { isMcpSessionGoneError } from "../remote-mcp.js";
import { McpConnectWaiters } from "./mcp-connect-waiters.js";
import {
  expectedFailure,
  isRejectedTokenError,
  McpConnectFailure,
  McpSecretChangedError,
} from "./mcp-connection-errors.js";
import { matchesMcpSession, mcpSessionFingerprint } from "./mcp-session-fingerprint.js";

// The OAuth persistence callback is synchronous. Adopt a fresh promise immediately
// so an older read cannot validate a new credential, even when the bytes match.
function signCredential(value: string) {
  return bestEffort("sign cached MCP credentials", mcpSessionFingerprint(value));
}

export type SessionEntry = {
  session: McpSession;
  revision: number;
  material: OAuthMaterial;
  signature?: ReturnType<typeof signCredential>;
  ref?: string;
  recordId?: string;
  /** For a process holding a renewable access token: when to replace it. */
  accessTokenExpiresAt?: number;
  /** Private directory holding the process's credential files; removed with the session. */
  credentialDir?: string;
  /** A local process, reaped after {@link McpConnectorOptions.idleMs} without use. */
  stdio: boolean;
  lastUsedAt: number;
  /** Resolved credential values the child may echo in errors or tool output. */
  launchSecrets?: string[];
};

type HealthWrite = {
  value: string;
  at: number;
  status: McpServerHealthUpdate["status"];
  revision?: number;
  queued: boolean;
  pending?: Promise<boolean>;
};

type PendingSession = {
  waiters: McpConnectWaiters;
  revision: number;
  promise: Promise<McpSession>;
  invalidated?: boolean;
  ref?: string;
};

export const DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_MS = 30_000;
export const DEFAULT_MCP_STDIO_IDLE_MS = 15 * 60_000;
/** How long a run waits for one server's tool list before going on without it. */
export const DEFAULT_MCP_DISCOVERY_TIMEOUT_MS = 20_000;
/** Skip rewriting an unchanged health observation more often than this. */
const HEALTH_REWRITE_MS = 60_000;

export type McpConnectorOptions = {
  stdioEnabled?: boolean;
  allowedCommands?: string[];
  network?: RemoteTransportDependencies;
  /** Audit sink for failed discovery. Without it the log line stays the only trace. With
   * `notify`, an expired sign-in also leaves its authorization card in the run's chat. */
  events?: Pick<ThreadEvents, "append"> &
    Partial<Pick<ThreadEvents, "notify" | "publishSpaceChange">>;
  allowPrivateEndpoint?: boolean;
  /** Where `npx` packages are installed; see `defaultMcpPackagesRoot`. */
  packagesDir?: string;
  /** Upper bound for installing an `npx` package. */
  installTimeoutMs?: number;
  /** Upper bound for a stdio process to answer the MCP handshake, after any install. */
  startupTimeoutMs?: number;
  /** Stop a stdio process unused for this long; 0 keeps processes until the connector closes. */
  idleMs?: number;
  /** Parent for private per-process credential directories; defaults to the OS temp directory. */
  credentialTempRoot?: string;
  /** How long a run waits for one server's tool list; 0 waits for the transport's own timeouts. */
  discoveryTimeoutMs?: number;
};

/** Redact complete credential documents and values a process may quote separately. */
function credentialContentSecrets(content: string): string[] {
  const values = content.length >= 8 ? [content] : [];
  const visit = (value: unknown, key = ""): void => {
    if (typeof value === "string") {
      if (
        value.length >= 8 &&
        (/(secret|token|key|password|private|credential)/i.test(key) ||
          (value.length >= 16 && looksLikeSecretValue(value)))
      )
        values.push(value);
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(child, key);
    }
  };
  try {
    visit(JSON.parse(content));
  } catch {
    for (const line of content.split(/\r?\n/).map((line) => line.trim())) {
      if (line.length >= 16 && looksLikeSecretValue(line)) values.push(line);
    }
  }
  return values;
}

/** Stop the process, then remove the credential files it was launched with. */
export async function closeEntry(entry: {
  session: McpSession;
  credentialDir?: string;
}): Promise<void> {
  await closeMcpResource(() =>
    entry.session.close(async () => {
      if (entry.credentialDir) await removeCredentialDir(entry.credentialDir);
    }),
  );
}

function removeCredentialDir(dir: string) {
  return rm(dir, { recursive: true, force: true }).catch(() => {
    // Filesystem errors can include credential paths; report only the failure.
    getLogger().warn("MCP credential file cleanup failed");
  });
}

export class McpSessions {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly connecting = new Map<string, PendingSession>();
  private readonly healthWrites = new Map<string, HealthWrite>();
  private readonly installCleanups = new Set<() => Promise<void>>();
  /** Session keys whose npx package is being installed right now. */
  private readonly installing = new Set<string>();
  private readonly shutdown = new AbortController();
  private reaper?: ReturnType<typeof setInterval>;
  private resolvedPackagesRoot?: string;
  private readonly inFlight = new WeakMap<McpSession, number>();
  private readonly expired = new WeakSet<McpSession>();
  private readonly unsubscribe: () => void;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: SecretStore,
    private readonly options: McpConnectorOptions = {},
    private readonly oauth?: McpOAuthBroker,
  ) {
    this.unsubscribe =
      this.secrets.onChange?.((ref) => {
        for (const [key, entry] of this.sessions) if (entry.ref === ref) void this.evict(key);
        for (const entry of this.connecting.values())
          if (entry.ref === ref) entry.invalidated = true;
      }) ?? (() => {});
  }

  /** The grant's credentials and the deployment's default client secrets, which are not in the grant. */
  oauthSecrets(material: OAuthMaterial): string[] {
    return [...oauthMaterialSecrets(material), ...(this.oauth?.defaultClientSecrets?.() ?? [])];
  }

  get(key: string) {
    return this.sessions.get(key);
  }

  hasRevision(key: string, revision: number) {
    return (
      this.sessions.get(key)?.revision === revision ||
      this.connecting.get(key)?.revision === revision
    );
  }

  isInstalling(key: string) {
    return this.installing.has(key);
  }

  private trackInstallation(server: McpServer) {
    void this.recordHealth(
      server.id,
      { status: "installing", message: null },
      {
        force: true,
        revision: server.revision,
      },
    );
    const marker = this.healthWrites.get(server.id);
    // A shared install may outlive this worker. Settlement and shutdown join the same cleanup.
    let settled: Promise<void> | undefined;
    const cleanup = async () => {
      if (marker && this.healthWrites.get(server.id) === marker)
        await this.clearInstallation(server);
      else await this.healthWrites.get(server.id)?.pending;
    };
    const finish = () => (settled ??= cleanup().finally(() => this.installCleanups.delete(finish)));
    this.installCleanups.add(finish);
    return finish;
  }

  async clearInstallation(server: McpServer) {
    // A detached install can settle after shutdown or another worker's successful check.
    const marker = this.healthWrites.get(server.id);
    let healthCheckedAt = server.healthCheckedAt ?? null;
    if (marker?.status === "installing" && marker.revision === server.revision) {
      const written = await marker.pending;
      const current = this.healthWrites.get(server.id);
      // If the advisory write failed, save's original timestamp still owns the marker.
      if (current === marker) {
        healthCheckedAt = new Date(marker.at);
        this.healthWrites.delete(server.id);
      } else if (current || written !== false) return;
    }
    await bestEffort(
      "clear MCP installation status",
      // Removing a marker is not a new observation. Preserve the timestamp so a
      // probe that already finished but is still closing its session can publish.
      this.prisma.mcpServer.updateMany({
        where: {
          id: server.id,
          revision: server.revision,
          healthStatus: "installing",
          healthCheckedAt,
        },
        data: { healthStatus: "unknown", healthMessage: null, healthToolCount: null },
      }),
    );
  }

  clearProbeHealth(serverId: string) {
    if (this.healthWrites.get(serverId)?.status !== "installing")
      this.healthWrites.delete(serverId);
  }

  /**
   * Persist a health observation without ever failing the caller. Throttle repeats for one
   * minute after a confirmed write, coalescing overlapping observations while it is pending.
   * `revision` is the one observed: a sign-in or edit bumps it, and a slower observation of
   * the old revision must not replace the new one's health.
   */
  async recordHealth(
    serverId: string,
    update: McpServerHealthUpdate,
    options: { force?: boolean; revision?: number } = {},
  ): Promise<void> {
    const value = JSON.stringify([
      update.status,
      update.message ?? null,
      update.toolCount ?? null,
      update.toolSucceeded ?? false,
      options.revision ?? null,
    ]);
    const last = this.healthWrites.get(serverId);
    const observedAt = update.observedAt ?? new Date();
    const now = observedAt.getTime();
    if (last && last.revision === options.revision && last.at > now) return;
    const duplicate = !options.force && last?.value === value && now - last.at < HEALTH_REWRITE_MS;
    if (duplicate && !last.pending) return;
    // Another worker can publish a failure after commit but before acknowledgement.
    // Only a write that has not started yet can carry a newer observation.
    if (duplicate && last.queued) {
      last.at = now;
      await last.pending;
      return;
    }
    const entry: HealthWrite = {
      value,
      at: now,
      status: update.status,
      revision: options.revision,
      queued: Boolean(last?.pending),
    };
    const persist = () => {
      entry.queued = false;
      return recordMcpServerHealth(
        this.prisma,
        serverId,
        { ...update, observedAt: new Date(entry.at) },
        options.revision,
      );
    };
    const pending = last?.pending ? last.pending.then(persist) : persist();
    entry.pending = pending;
    this.healthWrites.set(serverId, entry);
    const written = await pending;
    const current = this.healthWrites.get(serverId);
    if (current?.pending !== pending) return;
    // A newer check on another worker can reject this observation. Let a fresh listing retry.
    if (written) delete current.pending;
    else this.healthWrites.delete(serverId);
  }

  async close(probes: Iterable<Promise<unknown>> = []): Promise<void> {
    this.shutdown.abort(new Error("MCP session cache has closed"));
    this.unsubscribe();
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = undefined;
    const cached = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled([
      ...cached.map((entry) => closeEntry(entry)),
      ...probes,
      ...[...this.connecting.values()].map(({ promise }) => promise),
      ...[...this.installCleanups].map((cleanup) => cleanup()),
    ]);
    this.connecting.clear();
  }

  get isClosed(): boolean {
    return this.shutdown.signal.aborted;
  }

  private assertOpen(): void {
    this.shutdown.signal.throwIfAborted();
  }

  private packagesRoot(): string {
    this.resolvedPackagesRoot ??= this.options.packagesDir ?? defaultMcpPackagesRoot();
    return this.resolvedPackagesRoot;
  }

  sessionKey(server: McpServer, context: AdapterContext): string {
    // Identity headers are applied once, at connect time, so a session is only
    // valid for the identity it connected as. The key has to carry that identity.
    return `${server.id} ${context.spaceId} ${context.userId}`;
  }

  /** Stop stdio processes nobody used for `idleMs`. Returns how many were stopped. */
  async reapIdle(now = Date.now()): Promise<number> {
    const idleMs = this.options.idleMs ?? DEFAULT_MCP_STDIO_IDLE_MS;
    if (idleMs <= 0) return 0;
    const idle = [...this.sessions].filter(
      ([, entry]) =>
        entry.stdio &&
        (this.inFlight.get(entry.session) ?? 0) === 0 &&
        now - entry.lastUsedAt >= idleMs,
    );
    for (const [key, entry] of idle) {
      if (
        this.sessions.get(key) === entry &&
        (this.inFlight.get(entry.session) ?? 0) === 0 &&
        now - entry.lastUsedAt >= idleMs
      )
        await this.evict(key);
    }
    return idle.length;
  }

  private startReaper(): void {
    const idleMs = this.options.idleMs ?? DEFAULT_MCP_STDIO_IDLE_MS;
    if (this.isClosed || this.reaper || idleMs <= 0) return;
    this.reaper = setInterval(
      () => void this.reapIdle(),
      Math.max(1_000, Math.min(idleMs / 2, 60_000)),
    );
    this.reaper.unref?.();
  }

  /**
   * Stop reusing a session. A session other calls are still using is closed by the last of
   * them (see withSession), so one failure never cuts off another bot's running call.
   */
  private async evict(sessionKey: string): Promise<void> {
    const entry = this.sessions.get(sessionKey);
    if (!entry) return;
    this.sessions.delete(sessionKey);
    if ((this.inFlight.get(entry.session) ?? 0) > 0) {
      this.expired.add(entry.session);
      return;
    }
    await closeEntry(entry);
  }

  // A rotation can leave a healthy replacement in the cache before the caller handles the error.
  async evictOnFailure(sessionKey: string, error: unknown, signal: AbortSignal): Promise<void> {
    if (error instanceof McpSecretChangedError) return;
    if (signal.aborted && this.sessions.get(sessionKey)?.session.open) return;
    await this.evict(sessionKey);
  }

  private readCurrentSecretPointer(server: McpServer, context: AdapterContext) {
    return this.prisma.mcpServer.findFirst({
      where: {
        id: server.id,
        revision: server.revision,
        ...mcpServerIn(context),
      },
      select: { secretId: true },
    });
  }

  /**
   * Streamable HTTP servers answer 404 for a session they expired or lost on restart; many
   * (including the SDK's own "Server not initialized") answer 400 naming the session instead.
   * The request never ran there, so it is sent once more on a fresh session instead of failing.
   * While `use` runs, the session counts as active so the idle reaper leaves it alone.
   */
  async withSession<T>(
    server: McpServer,
    context: AdapterContext,
    use: (session: McpSession) => Promise<T>,
    options: { recordHealth?: boolean; sendsSessionId?: boolean } = {},
  ): Promise<T> {
    const sessionKey = this.sessionKey(server, context);
    let retriedRotation = false;
    let retriedSessionLoss = false;
    for (;;) {
      context.signal.throwIfAborted();
      let entry: SessionEntry;
      try {
        const selected = await this.sessionFor(server, context, options);
        const cached = this.sessions.get(sessionKey);
        if (cached?.session !== selected) throw new McpSecretChangedError();
        entry = cached;
        if (retriedRotation) {
          // A further rotation may have happened before this connection registered its ref.
          // Verify the adopted record once; a mismatch exhausts the existing retry budget.
          const checked = entry.signature;
          const current = await this.readCurrentSecretPointer(server, context);
          if (this.sessions.get(sessionKey) !== entry || entry.signature !== checked)
            throw new McpSecretChangedError();
          if (!current || (current.secretId ?? undefined) !== entry.recordId) {
            await this.evict(sessionKey);
            throw new McpSecretChangedError();
          }
          server.secretId = current.secretId;
        }
      } catch (error) {
        // No tool has run yet: reconnect once with the current credentials.
        context.signal.throwIfAborted();
        this.assertOpen();
        if (retriedRotation || !(error instanceof McpSecretChangedError)) throw error;
        retriedRotation = true;
        // Cleanup may leave the old secret row readable after the server moved on.
        // Retry from its current pointer, rather than reconnecting with that old row.
        const current = await this.readCurrentSecretPointer(server, context);
        if (!current) throw error;
        // Keep the caller's snapshot current too: execute reads the app resource
        // with this same object after the tool call has recovered its session.
        server.secretId = current.secretId;
        continue;
      }
      context.signal.throwIfAborted();
      this.assertOpen();
      const { session } = entry;
      this.inFlight.set(session, (this.inFlight.get(session) ?? 0) + 1);
      try {
        return await use(session);
      } catch (error) {
        context.signal.throwIfAborted();
        const hadSession = options.sendsSessionId === true || !session.requestMode;
        if (retriedSessionLoss || !hadSession || !isMcpSessionGoneError(error)) throw error;
        retriedSessionLoss = true;
        // Stop reusing the expired session immediately, but let its other requests
        // receive their own responses before closing the shared SDK client.
        if (this.sessions.get(sessionKey)?.session === session) this.sessions.delete(sessionKey);
        this.expired.add(session);
      } finally {
        entry.lastUsedAt = Date.now();
        const remaining = (this.inFlight.get(session) ?? 1) - 1;
        this.inFlight.set(session, remaining);
        if (remaining === 0 && this.expired.has(session)) await closeEntry(entry);
      }
    }
  }

  private async sessionFor(
    server: McpServer,
    context: AdapterContext,
    options?: { recordHealth?: boolean },
  ): Promise<McpSession> {
    this.assertOpen();
    context.signal.throwIfAborted();
    const sessionKey = this.sessionKey(server, context);
    const existing = this.sessions.get(sessionKey);
    if (existing && existing.revision === server.revision) {
      existing.lastUsedAt = Date.now();
      // A stdio process reads its access token once at launch; relaunch it before the
      // token lapses so it starts with the renewed one.
      if (
        existing.accessTokenExpiresAt !== undefined &&
        Date.now() >= existing.accessTokenExpiresAt - TOKEN_REFRESH_SKEW_MS &&
        (this.inFlight.get(existing.session) ?? 0) === 0
      )
        await this.evict(sessionKey);
      // Every credential write stores a new record without bumping the revision, so a
      // different record means another process (an API or worker) changed the grant.
      else if ((server.secretId ?? undefined) !== existing.recordId) await this.evict(sessionKey);
      else if (existing.ref && server.secretId) {
        // A concurrent refresh can replace either the session or its credentials.
        const checked = existing.signature;
        let valid: boolean;
        try {
          const plaintext = await this.secrets.load(existing.ref, {
            recordId: existing.recordId ?? server.secretId,
            signal: context.signal,
          });
          const signature = await checked;
          valid = signature !== undefined && (await matchesMcpSession(signature, plaintext));
        } catch (error) {
          context.signal.throwIfAborted();
          if (existing.signature !== checked) throw new McpSecretChangedError();
          if (this.sessions.get(sessionKey) === existing) await this.evict(sessionKey);
          // Never reuse an unverified grant or expose the secret provider's response.
          if (error instanceof SecretStoreUnavailableError) throw new SecretStoreUnavailableError();
          throw error;
        }
        context.signal.throwIfAborted();
        // A refresh can replace credentials in place. Retry from the current database pointer.
        if (existing.signature !== checked) throw new McpSecretChangedError();
        if (!valid && this.sessions.get(sessionKey) === existing) await this.evict(sessionKey);
      }
      // A fresh read can detect rotation and synchronously evict this entry.
      if (this.sessions.get(sessionKey) === existing) return existing.session;
      return this.sessionFor(server, context, options);
    }
    const pending = this.connecting.get(sessionKey);
    const retry = () => this.sessionFor(server, context, options);
    if (pending?.revision === server.revision)
      return pending.waiters.wait(pending.promise, context.signal, retry);
    if (pending) {
      await withAbort(Promise.allSettled([pending.promise]), context.signal);
      await this.evict(sessionKey);
      return this.sessionFor(server, context, options);
    }
    if (existing) {
      await this.evict(sessionKey);
      return this.sessionFor(server, context, options);
    }

    let connected: SessionEntry | undefined;
    let adoptedNewRef = false;
    const waiters = new McpConnectWaiters();
    const promise = this.connectSession(
      server,
      { ...context, signal: waiters.signal },
      (ref, recordId, signature) => {
        const entry = this.connecting.get(sessionKey);
        if (entry?.promise === promise) {
          // Adopting a newer secret supersedes an invalidation of the ref it replaced;
          // we re-verify revision and secretId against Postgres before caching the session.
          if (entry.ref !== undefined && ref !== entry.ref) {
            adoptedNewRef = true;
            entry.invalidated = false;
          }
          entry.ref = ref;
        }
        const live = this.sessions.get(sessionKey);
        if (live && live === connected) {
          live.ref = ref;
          live.recordId = recordId;
          live.signature = signature;
        }
      },
      options,
    ).then(
      async ({
        session,
        material,
        ref,
        signature,
        recordId,
        accessTokenExpiresAt,
        credentialDir,
        launchSecrets,
      }) => {
        if (this.connecting.get(sessionKey)?.invalidated) {
          await closeEntry({ session, credentialDir });
          throw new McpSecretChangedError();
        }
        if (adoptedNewRef) {
          const current = await this.readCurrentSecretPointer(server, context);
          if (
            !current ||
            (current.secretId ?? undefined) !== recordId ||
            this.connecting.get(sessionKey)?.invalidated
          ) {
            await closeEntry({ session, credentialDir });
            throw new McpSecretChangedError();
          }
        }
        if (this.isClosed || waiters.signal.aborted) {
          await closeEntry({ session, credentialDir });
          waiters.signal.throwIfAborted();
          this.assertOpen();
        }
        connected = {
          session,
          revision: server.revision,
          material,
          ref,
          signature,
          recordId,
          accessTokenExpiresAt,
          credentialDir,
          stdio: server.transport === "stdio",
          lastUsedAt: Date.now(),
          launchSecrets,
        };
        this.sessions.set(sessionKey, connected);
        if (connected.stdio) this.startReaper();
        return session;
      },
      (error: unknown) => {
        // connectSession has already closed the failed connection and sanitized its error.
        // Share the rotation result with every caller waiting on this connection.
        if (this.connecting.get(sessionKey)?.invalidated) throw new McpSecretChangedError();
        throw error;
      },
    );
    this.connecting.set(sessionKey, { revision: server.revision, promise, waiters });
    const clear = () => {
      if (this.connecting.get(sessionKey)?.promise === promise) this.connecting.delete(sessionKey);
    };
    void promise.then(clear, clear);
    return waiters.wait(promise, context.signal, retry);
  }

  async connectSession(
    server: McpServer,
    context: AdapterContext,
    onRef: (
      ref: string | undefined,
      recordId: string | undefined,
      signature?: ReturnType<typeof signCredential>,
    ) => void,
    options?: { recordHealth?: boolean },
  ): Promise<{
    session: McpSession;
    material: OAuthMaterial;
    ref?: string;
    signature?: ReturnType<typeof signCredential>;
    recordId?: string;
    accessTokenExpiresAt?: number;
    credentialDir?: string;
    launchSecrets?: string[];
  }> {
    this.assertOpen();
    let session = new McpSession({ elicitation: true });
    let credentialDir: string | undefined;
    const launchSecrets: string[] = [];
    // Hoisted so a throw after the secret is decoded can still hand the material out.
    let material: OAuthMaterial | undefined;
    // What the process was handed; its stderr can echo any of it.
    try {
      let secret = server.secretId
        ? await this.prisma.secret.findFirst({
            where: { id: server.secretId, ...serverSecretIn(context) },
          })
        : null;
      if (server.secretId && !secret) {
        // OAuth refresh replaces the secret without updating this run's server snapshot.
        const current = await this.readCurrentSecretPointer(server, context);
        // The server was edited, reconnected or removed from the space after this run read it.
        // Re-adding it keeps its revision, so only wait briefly.
        if (!current)
          throw new McpConnectFailure("MCP server changed while connecting", "unreachable");
        if (current.secretId) {
          secret = await this.prisma.secret.findFirst({
            where: { id: current.secretId, ...serverSecretIn(context) },
          });
        }
        if (!secret) throw new McpSecretChangedError(true);
      }
      let ref = secret?.ciphertext;
      let recordId = secret?.id;
      if (secret) onRef(secret.ciphertext, secret.id);
      const plaintext = secret
        ? await this.secrets.load(secret.ciphertext, {
            recordId: secret.id,
            signal: context.signal,
          })
        : undefined;
      this.assertOpen();
      let signature = plaintext === undefined ? undefined : signCredential(plaintext);
      material = plaintext === undefined ? {} : (JSON.parse(plaintext) as OAuthMaterial);
      const loaded = { material, ...(secret ? { secretId: secret.id } : {}) };
      // Rows saved before arguments moved into the secret still hold them in plaintext.
      const args = material.args ?? (Array.isArray(server.args) ? server.args.map(String) : []);
      launchSecrets.push(...launchArgSecrets(args));
      const env = { ...(material.env ?? {}) };
      const onPersisted = (record?: { id: string; ref: string; material: OAuthMaterial }) => {
        ref = record?.ref;
        recordId = record?.id;
        signature = record ? signCredential(JSON.stringify(record.material)) : undefined;
        onRef(ref, recordId, signature);
      };
      let accessTokenExpiresAtMs: number | undefined;
      if (server.transport === "stdio") {
        const command = String(server.command ?? "");
        // The allowlist names the configured launcher (`npx`), checked before any install.
        // Only a deployment change or an edit to the server fixes a refusal, so wait for one.
        const refusal = mcpStdioRefusal(command, this.options);
        if (refusal) throw new McpConnectFailure(refusal, "reconnect");
        const npx = parseNpxLaunch(command, args);
        if (!npx && isNpxCommand(command))
          throw new McpConnectFailure("This npx command isn't supported here", "reconnect");
        let installedBin: InstalledMcpBin | undefined;
        if (npx) {
          // Install outside the startup timeout, once per package, into the shared volume.
          // npm sees the server's literal settings (e.g. NPM_CONFIG_*), never a grant.
          const installEnv = Object.fromEntries(
            Object.entries(env).filter(
              ([, value]) => mcpOAuthEnvReferences(value).fields.length === 0,
            ),
          );
          const installKey = this.sessionKey(server, context);
          const recordInstallHealth = options?.recordHealth !== false;
          let finishInstall: (() => Promise<void>) | undefined;
          try {
            installedBin = await ensureMcpPackage(npx.spec, {
              root: this.packagesRoot(),
              binName: npx.binName,
              timeoutMs: this.options.installTimeoutMs,
              signal: AbortSignal.any([context.signal, this.shutdown.signal]),
              env: installEnv,
              onSettled: async () => finishInstall?.(),
              onInstall: () => {
                // The asynchronous package cache check can outlast this session manager.
                this.assertOpen();
                this.installing.add(installKey);
                if (!recordInstallHealth) return;
                finishInstall = this.trackInstallation(server);
              },
            });
          } finally {
            this.installing.delete(installKey);
          }
          this.assertOpen();
        }
        let launchEnv = env;
        const files = material.files ?? {};
        const references = [...Object.values(env), ...Object.values(files)].map(
          (value) => mcpOAuthEnvReferences(value).fields,
        );
        let values: Partial<Record<McpOAuthEnvField, string>> = {};
        if (references.some((fields) => fields.length > 0)) {
          // The host holds the OAuth grant; the process only sees the values it asks for.
          const provider = await this.oauth?.providerFor(server, context, loaded, onPersisted);
          const tokens = await provider?.tokens();
          const expiresAt = accessTokenExpiresAt(material.oauth);
          if (!tokens || (expiresAt !== undefined && Date.now() >= expiresAt))
            throw provider?.renewalPending
              ? new McpConnectFailure("MCP sign-in could not be renewed yet", "unreachable")
              : new McpReauthorizationRequiredError(server.id);
          values = {
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
            client_id: material.oauthClient?.client_id,
            client_secret: material.oauthClient?.client_secret,
            expires_at: expiresAt === undefined ? undefined : String(expiresAt),
            scope: tokens.scope ?? material.oauthClient?.scope,
            token_type: tokens.token_type,
          };
          launchEnv = resolveMcpOAuthEnv(env, values);
          if (
            tokens.refresh_token &&
            references.some(
              (fields) => fields.includes("access_token") || fields.includes("expires_at"),
            )
          )
            accessTokenExpiresAtMs = expiresAt;
        }
        const resolvedFiles = Object.entries(files).map(
          ([key, template]) => [key, resolveMcpOAuthFileTemplate(template, values, key)] as const,
        );
        for (const [key, template] of Object.entries(env)) {
          const value = launchEnv[key];
          if (mcpOAuthEnvReferences(template).fields.length > 0 && value && value.length >= 8)
            launchSecrets.push(value);
        }
        for (const [key, content] of resolvedFiles) {
          if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error("Invalid MCP credential file name");
          launchSecrets.push(...credentialContentSecrets(content));
        }
        if (resolvedFiles.length > 0) {
          // One private directory per launched process. A file path replaces an env value of
          // the same name; the API rejects such overlaps, so this is only a safe fallback.
          credentialDir = await mkdtemp(
            join(this.options.credentialTempRoot ?? tmpdir(), "rakazo-mcp-"),
          );
          const dir = credentialDir;
          const previousOnClose = session.client.onclose;
          session.client.onclose = () => {
            try {
              previousOnClose?.();
            } finally {
              void removeCredentialDir(dir);
            }
          };
          launchEnv = { ...launchEnv };
          for (const [key, content] of resolvedFiles) {
            const path = join(credentialDir, key);
            await writeFile(path, content, { mode: 0o600 });
            launchEnv[key] = path;
          }
        }
        this.assertOpen();
        await session.connectStdio({
          command,
          args: npx ? npx.binArgs : args,
          installedBin,
          env: launchEnv,
          allowedCommands: this.options.allowedCommands ?? [],
          signal: context.signal,
          timeoutMs: this.options.startupTimeoutMs ?? DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_MS,
        });
      } else {
        const url = server.endpoint;
        if (!url) throw new Error("MCP endpoint is required");
        const endpoint = new URL(url);
        const localHttp =
          endpoint.protocol === "http:" && isLocalhostOrLoopbackIp(endpoint.hostname);
        const allowPrivateEndpoint = this.options.allowPrivateEndpoint === true;
        const authProvider =
          (!localHttp || allowPrivateEndpoint) && this.oauth
            ? await this.oauth.providerFor(server, context, loaded, onPersisted)
            : undefined;
        const staticToken = material.secret ? mcpBearerHeader(material.secret) : undefined;
        const headers = {
          ...(material.headers ?? {}),
          ...(staticToken ? { Authorization: staticToken } : {}),
        };
        const connect = () => {
          this.assertOpen();
          return session.connectRemote({
            url,
            urlPolicy: {
              allowHttpLocalhost: localHttp,
              allowLocalHttpCredentials: localHttp,
              allowPrivateEndpoint,
              publicHttpOrigin:
                endpoint.protocol === "http:" && !authProvider && !Object.keys(headers).length
                  ? endpoint.origin
                  : undefined,
            },
            transport: server.transport === "sse" ? "sse" : "streamable-http",
            allowLegacySse: server.transport === "sse",
            headerPolicy: { headers },
            fallbackToSse: false,
            authProvider,
            network: this.options.network,
            signal: context.signal,
          });
        };
        try {
          await connect();
        } catch (error) {
          if (!authProvider || !isRejectedTokenError(error)) throw error;
          await authProvider.replaceRejectedToken();
          await closeMcpResource(() => session.close());
          session = new McpSession({ elicitation: true });
          await connect();
        }
      }
      return {
        session,
        material,
        ref,
        signature,
        recordId,
        accessTokenExpiresAt: accessTokenExpiresAtMs,
        credentialDir,
        launchSecrets,
      };
    } catch (error) {
      await closeEntry({ session, credentialDir });
      // Redact here, while the material is still in hand. This one rejection is handed
      // to every caller waiting on the same pending connect, and none of them can see
      // the secrets: the session never reached `sessions`. Sanitizing per caller would
      // cover only whoever looked first.
      if (!material) throw error;
      if (error instanceof McpReauthorizationRequiredError) throw error;
      throw new McpConnectFailure(
        sanitizeConnectorError(error, [...this.oauthSecrets(material), ...launchSecrets]),
        isRejectedTokenError(error) ? "reconnect" : expectedFailure(error),
      );
    }
  }
}
