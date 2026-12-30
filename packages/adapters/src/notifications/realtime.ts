import { randomUUID } from "node:crypto";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { settleWithTimeout } from "@rakazo/core";
import { DATABASE_KEEPALIVE, setServerKeepalive } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Notification } from "pg";
import { Client } from "pg";

const POSTGRES_CHANNEL = "rakazo_events";
const isChange = (topic: string) =>
  topic.startsWith("space-changes:") || topic.startsWith("organization-changes:");
const MAX_NOTIFY_PAYLOAD_BYTES = 7_900;
/** A database that vanished never confirms the close, and TCP gives up only after many minutes. */
const CLOSE_TIMEOUT_MS = 5_000;

type Subscriber = (payload: string) => void;

function notifySubscribers<T>(subscribers: Iterable<(value: T) => void>, payload: T): void {
  for (const subscriber of [...subscribers]) {
    try {
      subscriber(payload);
    } catch {
      // One broken local subscriber must not block the others.
    }
  }
}

export interface RealtimeListenerClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
  on(event: "notification", listener: (notification: Notification) => void): this;
  on(event: "error" | "end", listener: () => void): this;
  removeAllListeners(): this;
  readonly connection: { readonly stream: { destroy(): unknown } };
}

export interface PostgresRealtimeOptions {
  connectionString: string;
  publisher: {
    query(sql: string, values: unknown[]): Promise<unknown>;
  };
  clientFactory?: () => RealtimeListenerClient;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  random?: () => number;
}

export class PostgresRealtimeFanout implements RealtimeFanout {
  // LISTEN sees the same commit order on every replica, including topics with no local readers.
  private readonly history = new Map<string, { topic: string; payload: string }>();
  private historyEvicted = false;
  private connectedAt?: number;
  private cursor?: string;

  changeCursor() {
    return this.client ? this.cursor : undefined;
  }

  changesSince(cursor: string) {
    if (!this.client || !this.history.has(cursor)) return undefined;
    const changes = [];
    let found = false;
    for (const [id, change] of this.history) {
      if (found) changes.push(change);
      if (id === cursor) found = true;
    }
    return changes;
  }

  changeHistoryStats() {
    return {
      connected: Boolean(this.client),
      historySize: this.history.size,
      evicted: this.historyEvicted,
      listenerUptimeMs: this.connectedAt !== undefined ? Date.now() - this.connectedAt : null,
    };
  }

  private readonly connectionListeners = new Set<(connected: boolean) => void>();
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly clientFactory: () => RealtimeListenerClient;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly random: () => number;
  private client: RealtimeListenerClient | undefined;
  private connectingClient: RealtimeListenerClient | undefined;
  private connecting: Promise<void> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private closed = false;

  constructor(private readonly options: PostgresRealtimeOptions) {
    this.clientFactory =
      options.clientFactory ??
      (() =>
        new Client({
          connectionString: options.connectionString,
          application_name: "rakazo-realtime",
          connectionTimeoutMillis: 5_000,
          // An idle listener never writes, so without probes a failover leaves it deaf.
          ...DATABASE_KEEPALIVE,
        }) as RealtimeListenerClient);
    this.reconnectBaseMs = options.reconnectBaseMs ?? 250;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 10_000;
    this.random = options.random ?? Math.random;
  }

  describe() {
    return {
      id: "postgres",
      contractVersion: "1",
      adapterVersion: "0.2.0",
      capabilities: { distributed: true, push: true },
    };
  }

  async publish(topic: string, payload: string): Promise<void> {
    const envelope = JSON.stringify({
      topic,
      payload,
      id: isChange(topic) ? randomUUID() : undefined,
    });
    if (Buffer.byteLength(envelope, "utf8") > MAX_NOTIFY_PAYLOAD_BYTES) {
      throw new Error("Realtime signal exceeds the PostgreSQL NOTIFY payload limit");
    }
    await this.options.publisher.query("SELECT pg_notify($1, $2)", [POSTGRES_CHANNEL, envelope]);
  }

  async subscribe(topic: string, onMessage: Subscriber): Promise<() => Promise<void>> {
    if (this.closed) throw new Error("Realtime fanout is closed");
    const topicSubscribers = this.subscribers.get(topic) ?? new Set<Subscriber>();
    topicSubscribers.add(onMessage);
    this.subscribers.set(topic, topicSubscribers);
    void this.ensureConnected().catch(() => undefined);

    let subscribed = true;
    return async () => {
      if (!subscribed) return;
      subscribed = false;
      const current = this.subscribers.get(topic);
      current?.delete(onMessage);
      if (current?.size === 0) this.subscribers.delete(topic);
    };
  }

  /** Reports current and subsequent listener availability for transient events. */
  watchConnection(listener: (connected: boolean) => void) {
    this.connectionListeners.add(listener);
    notifySubscribers([listener], Boolean(this.client));
    return () => this.connectionListeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    notifySubscribers(this.connectionListeners, false);
    this.connectionListeners.clear();
    this.subscribers.clear();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const connectingClient = this.connectingClient;
    this.connectingClient = undefined;
    if (connectingClient) await this.disposeClient(connectingClient);
    const client = this.client;
    this.client = undefined;
    if (client) await this.disposeClient(client);
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed || this.client || this.subscribers.size === 0) return;
    if (!this.connecting) {
      this.connecting = this.connectClient().finally(() => {
        this.connecting = undefined;
        if (!this.closed && this.subscribers.size > 0 && !this.client) this.scheduleReconnect();
      });
    }
    await this.connecting;
  }

  private async connectClient(): Promise<void> {
    const candidate = this.clientFactory();
    this.connectingClient = candidate;
    const disconnected = () => this.handleDisconnect(candidate);
    candidate.on("notification", (notification) => this.handleNotification(notification));
    candidate.on("error", disconnected);
    candidate.on("end", disconnected);
    try {
      await candidate.connect();
      await setServerKeepalive(candidate);
      await candidate.query(`LISTEN ${POSTGRES_CHANNEL}`);
      if (this.closed || this.subscribers.size === 0 || this.connectingClient !== candidate) {
        await this.disposeClient(candidate);
        return;
      }
      this.connectingClient = undefined;
      this.client = candidate;
      this.connectedAt = Date.now();
      const reconnectAttempt = this.reconnectAttempt;
      this.reconnectAttempt = 0;
      getLogger().info("realtime.listener.connected", {
        "realtime.reconnect_attempt": reconnectAttempt,
      });
      notifySubscribers(this.connectionListeners, true);
      this.notifySubscribersToCatchUp();
    } catch (error) {
      if (this.connectingClient === candidate) this.connectingClient = undefined;
      await this.disposeClient(candidate);
      throw error;
    }
  }

  private handleNotification(notification: Notification): void {
    if (notification.channel !== POSTGRES_CHANNEL || !notification.payload) return;
    try {
      const envelope: {
        topic?: unknown;
        payload?: unknown;
        id?: unknown;
      } = JSON.parse(notification.payload);
      if (typeof envelope.topic !== "string" || typeof envelope.payload !== "string") return;
      const { topic, payload, id } = envelope;
      if (this.client && isChange(topic)) {
        // Older publishers have no id. Their checkpoints work only on this listener.
        const key = typeof id === "string" ? id : randomUUID();
        this.history.set(key, { topic, payload });
        if (this.history.size > 4096) {
          this.history.delete(this.history.keys().next().value!);
          this.historyEvicted = true;
        }
        this.cursor = key;
      }
      const subscribers = this.subscribers.get(envelope.topic);
      if (!subscribers) return;
      notifySubscribers(subscribers, envelope.payload);
    } catch {
      // Ignore malformed signals. Durable events remain in the database.
    }
  }

  private notifySubscribersToCatchUp(): void {
    for (const subscribers of this.subscribers.values()) {
      notifySubscribers(subscribers, "");
    }
  }

  private handleDisconnect(candidate: RealtimeListenerClient): void {
    if (candidate === this.connectingClient) this.connectingClient = undefined;
    else if (candidate === this.client) {
      const historySize = this.history.size;
      const listenerUptimeMs =
        this.connectedAt !== undefined ? Date.now() - this.connectedAt : null;
      this.client = undefined;
      this.connectedAt = undefined;
      this.history.clear();
      this.historyEvicted = false;
      this.cursor = undefined;
      getLogger().warn("realtime.listener.disconnected", {
        "realtime.history_size": historySize,
        "realtime.listener_uptime_ms": listenerUptimeMs,
      });
      notifySubscribers(this.connectionListeners, false);
    } else return;
    void this.disposeClient(candidate);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.subscribers.size === 0 || this.reconnectTimer) return;
    const exponential = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** this.reconnectAttempt,
    );
    this.reconnectAttempt += 1;
    const delay = Math.max(1, Math.round(exponential * (0.75 + this.random() * 0.5)));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.ensureConnected().catch(() => undefined);
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async disposeClient(client: RealtimeListenerClient): Promise<void> {
    client.removeAllListeners();
    const ending = bestEffort("close realtime listener connection", client.end());
    if ((await settleWithTimeout(ending, CLOSE_TIMEOUT_MS)) === "timeout")
      client.connection.stream.destroy();
  }
}

export class InMemoryRealtimeFanout implements RealtimeFanout {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private closed = false;

  describe() {
    return {
      id: "memory",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { distributed: false, push: true },
    };
  }

  async publish(topic: string, payload: string): Promise<void> {
    if (this.closed) return;
    notifySubscribers(this.subscribers.get(topic) ?? [], payload);
  }

  async subscribe(topic: string, onMessage: Subscriber): Promise<() => Promise<void>> {
    if (this.closed) throw new Error("Realtime fanout is closed");
    const topicSubscribers = this.subscribers.get(topic) ?? new Set<Subscriber>();
    topicSubscribers.add(onMessage);
    this.subscribers.set(topic, topicSubscribers);
    let subscribed = true;
    return async () => {
      if (!subscribed) return;
      subscribed = false;
      const current = this.subscribers.get(topic);
      current?.delete(onMessage);
      if (current?.size === 0) this.subscribers.delete(topic);
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.subscribers.clear();
  }
}
