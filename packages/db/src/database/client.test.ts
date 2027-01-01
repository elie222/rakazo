import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import type { Pool, PoolClient } from "pg";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDb,
  installConnectRetry,
  installSaturationReport,
  isPoolCheckoutTimeout,
  isTooManyDatabaseConnections,
  parsePositiveInteger,
  retryOnTooManyConnections,
} from "./client.js";
import { runAsTenant } from "./row-security.js";

const pools: Array<{ end: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
});

describe("createDb", () => {
  it("caps the pg pool and swallows idle-client errors so they cannot crash the process", () => {
    const { pool } = createDb("postgres://rakazo:rakazo@127.0.0.1:9/rakazo", {
      poolMax: 3,
      applicationName: "rakazo-test",
    });
    pools.push(pool);

    expect(pool.options.max).toBe(3);
    expect(pool.options.connectionTimeoutMillis).toBe(10_000);
    expect(pool.options.idleTimeoutMillis).toBe(0);
    expect(pool.options.application_name).toBe("rakazo-test");
    expect(pool.listenerCount("error")).toBeGreaterThan(0);
    expect(pool.listenerCount("connect")).toBeGreaterThan(0);

    expect(() => pool.emit("error", new Error("idle client lost"))).not.toThrow();
  });

  it("closes idle clients only when the deployment asks for it", () => {
    const { pool } = createDb("postgres://rakazo:rakazo@127.0.0.1:9/rakazo", {
      idleTimeoutMillis: 30_000,
    });
    pools.push(pool);

    expect(pool.options.idleTimeoutMillis).toBe(30_000);
  });

  it("defaults to a four-connection pool", () => {
    const { pool } = createDb("postgres://rakazo:rakazo@127.0.0.1:9/rakazo");
    pools.push(pool);
    expect(pool.options.max).toBe(4);
  });

  it("logs timings and failures from the key pool's query checkout", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink], level: "debug" }));
    const sessionError = new Error("session setup failed");
    const connectError = new Error("Connection terminated due to connection timeout");
    let clock = 0;
    let failSession = false;
    let failConnect = false;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.spyOn(Client.prototype, "connect").mockImplementation(function (this: Client, callback) {
      clock += 1200;
      const done = callback as (error: Error | null, client: Client) => void;
      done(failConnect ? connectError : null, this);
    });
    vi.spyOn(Client.prototype, "query").mockImplementation(((...args: unknown[]) => {
      const callback = args.at(-1);
      if (typeof callback === "function") return callback(null, { rows: [] });
      clock += failSession ? 1500 : 50;
      return failSession ? Promise.reject(sessionError) : Promise.resolve({ rows: [] });
    }) as Client["query"]);
    vi.spyOn(Client.prototype, "end").mockImplementation((callback) => (callback as () => void)());
    const { contentKeys, pool } = createDb("postgres://rakazo:rakazo@127.0.0.1:9/rakazo", {
      applicationName: "rakazo-api",
    });
    try {
      await contentKeys.all("first-space");
      clock += 10_000;
      failSession = true;
      await expect(
        runAsTenant({ spaceId: "second-space", userId: "fake-user" }, () =>
          contentKeys.all("second-space"),
        ),
      ).rejects.toBe(sessionError);
      clock += 10_000;
      failConnect = true;
      await expect(contentKeys.all("third-space")).rejects.toBe(connectError);

      const warnings = sink.events.filter((event) => event.message === "db.pool.saturated");
      expect(warnings).toMatchObject([
        {
          "db.pool.name": "rakazo-api-keys",
          "db.pool.instance": expect.any(String),
          "db.pool.connection": "new",
          "db.pool.queue_ms": 0,
          // Opening the connection includes the 50ms keepalive statement.
          "db.pool.connect_ms": 1250,
          "db.pool.session_ms": 50,
          "db.pool.wait_ms": 1300,
        },
        {
          "db.pool.connection": "reused",
          "db.pool.connect_ms": 0,
          "db.pool.session_ms": 1500,
          "db.pool.failure": "session",
        },
        {
          "db.pool.acquire_ms": 1200,
          "db.pool.failure": "connect_timeout",
        },
      ]);
      expect(warnings[0]).not.toHaveProperty("db.pool.failure");
      expect(warnings[2]).not.toHaveProperty("db.pool.session_ms");
    } finally {
      await pool.end();
      vi.restoreAllMocks();
    }
  });

  it("logs timings, instance, and failures from the primary pool's query checkout", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink], level: "debug" }));
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.spyOn(Client.prototype, "connect").mockImplementation(function (this: Client, callback) {
      clock += 1200;
      const done = callback as (error: Error | null, client: Client) => void;
      done(null, this);
    });
    vi.spyOn(Client.prototype, "query").mockImplementation(((...args: unknown[]) => {
      const callback = args.at(-1);
      if (typeof callback === "function") return callback(null, { rows: [] });
      clock += 50;
      return Promise.resolve({ rows: [] });
    }) as Client["query"]);
    vi.spyOn(Client.prototype, "end").mockImplementation((callback) => (callback as () => void)());
    const { pool } = createDb("postgres://rakazo:rakazo@127.0.0.1:9/rakazo", {
      applicationName: "rakazo-api",
    });
    try {
      const client = await pool.connect();
      client.release();

      const warnings = sink.events.filter((event) => event.message === "db.pool.saturated");
      expect(warnings).toMatchObject([
        {
          "db.pool.name": "rakazo-api",
          "db.pool.instance": expect.any(String),
          "db.pool.connection": "new",
          "db.pool.queue_ms": 0,
          "db.pool.connect_ms": 1250,
          "db.pool.session_ms": 50,
          "db.pool.wait_ms": 1300,
        },
      ]);
    } finally {
      await pool.end();
      vi.restoreAllMocks();
    }
  });

  it("retries 53300 connect errors on the key pool", async () => {
    let attempts = 0;
    vi.spyOn(Client.prototype, "connect").mockImplementation(function (this: Client, callback) {
      attempts += 1;
      const done = callback as (error: Error | null, client: Client) => void;
      if (attempts === 1) {
        done(Object.assign(new Error("sorry, too many clients already"), { code: "53300" }), this);
        return;
      }
      done(null, this);
    });
    vi.spyOn(Client.prototype, "query").mockImplementation(((...args: unknown[]) => {
      const callback = args.at(-1);
      if (typeof callback === "function") return callback(null, { rows: [] });
      return Promise.resolve({ rows: [] });
    }) as Client["query"]);
    vi.spyOn(Client.prototype, "end").mockImplementation((callback) => (callback as () => void)());
    const { contentKeys, pool } = createDb("postgres://rakazo:rakazo@127.0.0.1:9/rakazo", {
      applicationName: "rakazo-api",
    });
    try {
      await expect(contentKeys.all("retry-space")).resolves.toEqual([]);
      expect(attempts).toBe(2);
    } finally {
      await pool.end();
      vi.restoreAllMocks();
    }
  });

  it("lets a transaction wait for a busy pool past Prisma's 2s default", async () => {
    const { prisma, pool } = createDb("postgres://rakazo:rakazo@127.0.0.1:9/rakazo");
    pools.push(pool);
    const released = new Error("connection freed after 2.5s");
    pool.connect = (() =>
      new Promise((_, reject) => setTimeout(() => reject(released), 2_500))) as Pool["connect"];

    await expect(prisma.$transaction(async () => "done")).rejects.toThrow(released.message);
  });

  it("refuses local master keys when a key manager is configured", () => {
    vi.stubEnv("MASTER_KEY_PROVIDER", "aws-kms");
    try {
      expect(() => createDb("postgres://rakazo:rakazo@127.0.0.1:9/rakazo")).toThrow(
        "MASTER_KEY_PROVIDER needs createDb(url, { keyProvider })",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("parsePositiveInteger", () => {
  it("falls back when the value is missing, zero, or not an integer", () => {
    expect(parsePositiveInteger(undefined, 8)).toBe(8);
    expect(parsePositiveInteger("0", 8)).toBe(8);
    expect(parsePositiveInteger("nope", 8)).toBe(8);
    expect(parsePositiveInteger("6", 8)).toBe(6);
  });
});

describe("isPoolCheckoutTimeout", () => {
  it("matches only pg-pool's checkout timeout", () => {
    expect(isPoolCheckoutTimeout(new Error("timeout exceeded when trying to connect"))).toBe(true);
    expect(
      isPoolCheckoutTimeout(new Error("Connection terminated due to connection timeout")),
    ).toBe(false);
    expect(isPoolCheckoutTimeout(undefined)).toBe(false);
  });
});

describe("isTooManyDatabaseConnections", () => {
  it("recognises Prisma P2037 and Postgres 53300", () => {
    expect(isTooManyDatabaseConnections({ code: "P2037" })).toBe(true);
    expect(isTooManyDatabaseConnections({ code: "53300" })).toBe(true);
    expect(
      isTooManyDatabaseConnections(
        new Error("Too many database connections opened: sorry, too many clients already"),
      ),
    ).toBe(true);
    expect(isTooManyDatabaseConnections(new Error("relation does not exist"))).toBe(false);
    expect(isTooManyDatabaseConnections(undefined)).toBe(false);
  });

  it("walks a nested cause, matching the pg-pool unhandledRejection shape", () => {
    const root = Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
    expect(isTooManyDatabaseConnections(new Error("pool.connect failed", { cause: root }))).toBe(
      true,
    );
  });
});

describe("retryOnTooManyConnections", () => {
  it("retries 53300 and returns the first success", async () => {
    const sleep = vi.fn(async () => undefined);
    let attempts = 0;
    const result = await retryOnTooManyConnections(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
        }
        return "ok";
      },
      { sleep },
    );
    expect(result).toBe("ok");
    expect(attempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("does not retry unrelated failures", async () => {
    const error = new Error("relation does not exist");
    await expect(
      retryOnTooManyConnections(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });
});

describe("installConnectRetry", () => {
  it("retries a callback checkout and hands the callback the client's release", async () => {
    vi.useFakeTimers();
    try {
      const client = { release: vi.fn() } as unknown as PoolClient;
      const tooMany = Object.assign(new Error("sorry, too many clients already"), {
        code: "53300",
      });
      const originalConnect = vi.fn().mockRejectedValueOnce(tooMany).mockResolvedValueOnce(client);
      const pool = { connect: originalConnect } as unknown as Pool;
      installConnectRetry(pool);
      const callback = vi.fn();
      pool.connect(callback);
      await vi.advanceTimersByTimeAsync(200);
      expect(originalConnect).toHaveBeenCalledTimes(2);
      expect(callback).toHaveBeenCalledWith(undefined, client, client.release);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes an unrelated failure to the callback without retrying", async () => {
    const error = new Error("connection refused");
    const originalConnect = vi.fn().mockRejectedValue(error);
    const pool = { connect: originalConnect } as unknown as Pool;
    installConnectRetry(pool);
    const callback = vi.fn();
    pool.connect(callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalled());
    expect(originalConnect).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(error, undefined, expect.any(Function));
  });
});

describe("installSaturationReport", () => {
  it("warns once per interval when a checkout waited for a connection", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink], level: "debug" }));
    let clock = 0;
    const waits = [1_500, 10, 2_000, 10_000];
    const pool = {
      options: { max: 4 },
      totalCount: 4,
      idleCount: 0,
      waitingCount: 3,
      connect: (callback?: (err: undefined, client: PoolClient, done: () => void) => void) => {
        clock += waits.shift() ?? 0;
        const client = {} as PoolClient;
        if (!callback) return Promise.resolve(client);
        callback(undefined, client, () => undefined);
      },
    } as unknown as Pool;
    installSaturationReport(pool, "rakazo-api", () => clock);

    await pool.connect();
    pool.connect(() => undefined);
    await pool.connect();
    await pool.connect();

    const warnings = sink.events.filter((event) => event.message === "db.pool.saturated");
    expect(warnings).toMatchObject([
      {
        "db.pool.name": "rakazo-api",
        "db.pool.max": 4,
        "db.pool.waiting": 3,
        "db.pool.wait_ms": 1_500,
      },
      { "db.pool.wait_ms": 10_000 },
    ]);
  });
});
