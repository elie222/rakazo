import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import type { Notification } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RealtimeListenerClient } from "./realtime.js";
import { InMemoryRealtimeFanout, PostgresRealtimeFanout } from "./realtime.js";

class FakeClient implements RealtimeListenerClient {
  readonly queries: string[] = [];
  ended = false;
  readonly connection = { stream: { destroy: vi.fn() } };
  private readonly listeners = new Map<string, Set<(...args: never[]) => void>>();

  constructor(private readonly connectPromise: Promise<unknown> = Promise.resolve()) {}

  async connect() {
    return this.connectPromise;
  }

  async query(sql: string) {
    this.queries.push(sql);
  }

  async end() {
    this.ended = true;
  }

  on(event: string, listener: (...args: never[]) => void): this {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  removeAllListeners(): this {
    this.listeners.clear();
    return this;
  }

  notify(channel: string, payload: string) {
    this.emit("notification", { channel, payload } as Notification);
  }

  disconnect() {
    this.emit("end");
  }

  private emit(event: string, ...args: unknown[]) {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      (listener as (...values: unknown[]) => void)(...args);
    }
  }
}

function setup(options: { reconnectBaseMs?: number } = {}) {
  const clients: FakeClient[] = [];
  const published: Array<{ sql: string; values: unknown[] }> = [];
  const realtime = new PostgresRealtimeFanout({
    connectionString: "postgres://unused",
    publisher: {
      query: async (sql, values) => {
        published.push({ sql, values });
      },
    },
    clientFactory: () => {
      const client = new FakeClient();
      clients.push(client);
      return client;
    },
    reconnectBaseMs: options.reconnectBaseMs,
    reconnectMaxMs: options.reconnectBaseMs,
    random: () => 0,
  });
  return { realtime, clients, published };
}

describe("PostgresRealtimeFanout", () => {
  afterEach(() => vi.useRealTimers());

  it("shares one fixed-channel listener across many logical subscribers", async () => {
    const { realtime, clients } = setup();
    const received = Array.from({ length: 200 }, () => vi.fn());
    const unsubscribers = await Promise.all(
      received.map((subscriber, index) =>
        realtime.subscribe(index % 2 === 0 ? "thread:a" : "thread:b", subscriber),
      ),
    );

    expect(clients).toHaveLength(1);
    await vi.waitFor(() =>
      expect(clients[0]?.queries).toEqual([
        expect.stringContaining("tcp_keepalives_idle"),
        "LISTEN rakazo_events",
      ]),
    );
    received.forEach((subscriber) => {
      subscriber.mockClear();
    });
    clients[0]?.notify(
      "rakazo_events",
      JSON.stringify({ topic: "thread:a", payload: '{"cursor":3}' }),
    );
    expect(received.filter((subscriber) => subscriber.mock.calls.length > 0)).toHaveLength(100);

    clients[0]?.notify("rakazo_events", "malformed");
    clients[0]?.notify("another_channel", JSON.stringify({ topic: "thread:a", payload: "x" }));
    await Promise.all(unsubscribers.map((unsubscribe) => unsubscribe()));
    expect(clients[0]?.ended).toBe(false);
    await realtime.close();
    expect(clients[0]?.ended).toBe(true);
  });

  it("publishes a small envelope and rejects oversized signals", async () => {
    const { realtime, published } = setup();
    await realtime.publish("thread:a", "wake");
    expect(published[0]?.sql).toBe("SELECT pg_notify($1, $2)");
    expect(published[0]?.values[0]).toBe("rakazo_events");
    expect(JSON.parse(String(published[0]?.values[1] ?? "{}"))).toEqual({
      topic: "thread:a",
      payload: "wake",
    });
    await expect(realtime.publish("thread:a", "x".repeat(8_000))).rejects.toThrow("payload limit");
    await realtime.close();
  });

  it("shares change checkpoints across replicas and discards history on a listener gap", async () => {
    vi.useFakeTimers();
    const first = setup();
    const second = setup({ reconnectBaseMs: 1 });
    for (const { realtime } of [first, second]) await realtime.subscribe("unrelated", () => {});
    await vi.advanceTimersByTimeAsync(0);
    const topic = "space-changes:one";
    await first.realtime.publish(topic, "pins");
    for (const { clients } of [first, second])
      clients[0]?.notify("rakazo_events", String(first.published[0]?.values[1]));
    const cursor = first.realtime.changeCursor();
    if (!cursor) throw new Error("Missing checkpoint");
    second.clients[0]?.notify("rakazo_events", JSON.stringify({ topic, payload: "runs" }));
    expect(second.realtime.changesSince(cursor)).toEqual([{ topic, payload: "runs" }]);
    second.clients[0]?.disconnect();
    await vi.advanceTimersByTimeAsync(1);
    expect(second.realtime.changesSince(cursor)).toBeUndefined();
    await first.realtime.close();
    await second.realtime.close();
  });

  it("reconnects one listener after a disconnect", async () => {
    vi.useFakeTimers();
    const { realtime, clients } = setup({ reconnectBaseMs: 1 });
    const received = vi.fn();
    const states: boolean[] = [];
    const unwatch = realtime.watchConnection((connected) => states.push(connected));
    await realtime.subscribe("thread:a", received);
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual([false, true]);
    received.mockClear();
    clients[0]?.disconnect();
    expect(states.at(-1)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(clients).toHaveLength(2);
    expect(states).toEqual([false, true, false, true]);
    unwatch();
    expect(received).toHaveBeenCalledWith("");
    received.mockClear();
    clients[1]?.notify(
      "rakazo_events",
      JSON.stringify({ topic: "thread:a", payload: "after-reconnect" }),
    );
    expect(received).toHaveBeenCalledWith("after-reconnect");
    await realtime.close();
  });

  it("keeps delivering and reconnecting when a connection observer throws", async () => {
    vi.useFakeTimers();
    const { realtime, clients } = setup({ reconnectBaseMs: 1 });
    const received = vi.fn();
    realtime.watchConnection((connected) => {
      if (connected) throw new Error("broken observer");
    });
    await realtime.subscribe("thread:a", received);
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toHaveBeenCalledWith("");
    clients[0]?.disconnect();
    await vi.advanceTimersByTimeAsync(1);
    clients[1]?.notify("rakazo_events", JSON.stringify({ topic: "thread:a", payload: "wake" }));
    expect(received).toHaveBeenCalledWith("wake");
    await realtime.close();
  });

  it("does not block subscriptions or shutdown on a hung connection", async () => {
    const client = new FakeClient(new Promise(() => undefined));
    const realtime = new PostgresRealtimeFanout({
      connectionString: "postgres://unused",
      publisher: { query: async () => undefined },
      clientFactory: () => client,
    });

    const unsubscribe = await realtime.subscribe("thread:a", vi.fn());
    await unsubscribe();
    await realtime.close();
    expect(client.ended).toBe(true);
  });

  it("drops the connection when the database never confirms the close", async () => {
    vi.useFakeTimers();
    const { realtime, clients } = setup();
    await realtime.subscribe("thread:a", vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    const client = clients[0]!;
    client.end = () => new Promise(() => undefined);
    const closed = vi.fn();
    void realtime.close().then(closed);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(client.connection.stream.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.connection.stream.destroy).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
  });

  it("isolates subscriber errors and supports idempotent unsubscribe", async () => {
    const { realtime, clients } = setup();
    const healthy = vi.fn();
    const broken = await realtime.subscribe("thread:a", () => {
      throw new Error("broken subscriber");
    });
    const unsubscribe = await realtime.subscribe("thread:a", healthy);
    await Promise.resolve();
    clients[0]?.notify(
      "rakazo_events",
      JSON.stringify({ topic: "thread:a", payload: "still-delivered" }),
    );
    expect(healthy).toHaveBeenCalledWith("still-delivered");
    await broken();
    await unsubscribe();
    await unsubscribe();
    await realtime.close();
  });

  it("reports listener history stats and logs connect and disconnect transitions", async () => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      const { realtime, clients } = setup();
      expect(realtime.changeHistoryStats()).toEqual({
        connected: false,
        historySize: 0,
        evicted: false,
        listenerUptimeMs: null,
      });

      const unsubscribe = await realtime.subscribe("space-changes:s1", vi.fn());
      await vi.waitFor(() => expect(realtime.changeHistoryStats().connected).toBe(true));
      expect(realtime.changeHistoryStats().historySize).toBe(0);

      clients[0]?.notify(
        "rakazo_events",
        JSON.stringify({ topic: "space-changes:s1", payload: "pins", id: "c1" }),
      );
      expect(realtime.changeHistoryStats()).toMatchObject({
        connected: true,
        historySize: 1,
        evicted: false,
      });

      clients[0]?.disconnect();
      expect(realtime.changeHistoryStats()).toEqual({
        connected: false,
        historySize: 0,
        evicted: false,
        listenerUptimeMs: null,
      });
      expect(sink.events.map((e) => e.message)).toEqual([
        "realtime.listener.connected",
        "realtime.listener.disconnected",
      ]);
      expect(sink.events[1]?.["realtime.history_size"]).toBe(1);

      await unsubscribe();
      await realtime.close();
    } finally {
      installLogger(previous);
    }
  });
});

it("delivers in-memory signals despite a broken subscriber", async () => {
  const realtime = new InMemoryRealtimeFanout();
  const healthy = vi.fn();
  await realtime.subscribe("thread:a", () => {
    throw new Error("broken subscriber");
  });
  await realtime.subscribe("thread:a", healthy);
  await realtime.publish("thread:a", "wake");
  expect(healthy).toHaveBeenCalledWith("wake");
  await realtime.close();
});
