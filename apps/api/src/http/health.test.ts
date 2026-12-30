import { InfisicalSecretStore } from "@rakazo/adapters";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { DatabaseOutage } from "@rakazo/db";
import { logSinkHealth } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { infisicalFake } from "../../../../packages/adapters/src/secrets/secret-store-fake.js";
import {
  DATABASE_CHECK_TIMEOUT_MS,
  DATABASE_RECENT_SUCCESS_MS,
  databaseProbe,
  healthRoutes,
} from "./health.js";

const app = healthRoutes(() => ({ runtime: "pi", sandbox: "docker", revision: "abc123" }));

describe("health routes", () => {
  it("reports degraded readiness during a store outage and recovers on later reads", async () => {
    const fake = infisicalFake();
    const writer = new InfisicalSecretStore(fake.options);
    const record = await writer.put("fake", {
      operationId: "test",
      traceId: "test",
      userId: "test",
      spaceId: "test",
      signal: new AbortController().signal,
    });
    await writer.close();
    fake.offline = true;
    const store = new InfisicalSecretStore(fake.options);
    await store.start();
    const health = healthRoutes(() => ({ degraded: store.describe().capabilities.degraded }));
    try {
      const response = await health.request("/ready");
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ ok: false, degraded: true });
      expect((await health.request("/health")).status).toBe(200);
      fake.offline = false;
      await store.load(record.ref, record.id);
      expect((await health.request("/ready")).status).toBe(200);
    } finally {
      await store.close();
    }
  });
  it("reports a store outage that starts while the database probe is pending", async () => {
    let degraded = false;
    const probe = deferred();
    const health = healthRoutes(
      () => ({ degraded }),
      () => probe.promise,
    );
    const response = health.request("/ready");
    degraded = true;
    probe.resolve();
    expect((await response).status).toBe(503);
  });

  it("reports not ready while the database is unreachable", async () => {
    let up = false;
    const health = healthRoutes(
      () => ({}),
      async () => {
        if (!up) throw new Error("connection refused");
      },
    );
    const response = await health.request("/ready");
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      degraded: false,
      database: "unreachable",
    });
    expect((await health.request("/health")).status).toBe(200);
    up = true;
    expect((await health.request("/ready")).status).toBe(200);
  });

  it("answers 503 at the deadline while the database hangs, with one probe at a time", async () => {
    vi.useFakeTimers();
    try {
      const check = vi.fn(() => new Promise<never>(() => {}));
      const health = healthRoutes(() => ({}), check);
      const first = health.request("/ready");
      const second = health.request("/ready");
      expect((await health.request("/health")).status).toBe(200);
      await vi.advanceTimersByTimeAsync(DATABASE_CHECK_TIMEOUT_MS);
      expect((await first).status).toBe(503);
      expect((await second).status).toBe(503);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps public liveness free of deployment details", async () => {
    const response = await app.request("/health");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it("serves details to direct requests on the API port", async () => {
    const response = await app.request("/internal/health");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      instanceId: expect.any(String),
      runtime: "pi",
      sandbox: "docker",
      revision: "abc123",
      // Log sink health is process-wide, so other suites in this worker may have moved it.
      telemetry: logSinkHealth(),
    });
  });

  it("hides details from requests that came through a reverse proxy", async () => {
    const proxied: Record<string, string>[] = [
      { "x-forwarded-for": "203.0.113.7" },
      { forwarded: "for=203.0.113.7;proto=https" },
    ];
    for (const headers of proxied) {
      const response = await app.request("/internal/health", { headers });
      expect(response.status).toBe(404);
    }
  });

  /** Answers as a connection from `remoteAddress` would, which app.request has no socket for. */
  const fromPeer = (remoteAddress: string, headers: Record<string, string> = {}) =>
    app.fetch(new Request("http://api.test/internal/health", { headers }), {
      incoming: { socket: { remoteAddress } },
    });

  it("answers deployment details to a caller on this deployment's network", async () => {
    // Loopback, the IPv4-mapped form a dual-stack listener reports, and the bridge address a
    // published container port reports, which is how the documented curls reach the API port.
    for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "172.18.0.1"]) {
      const response = await fromPeer(address);
      expect(response.status).toBe(200);
      expect(Object.keys(await response.json())).toContain("revision");
    }
  });

  it("hides details from a caller on the public internet", async () => {
    for (const address of ["203.0.113.7", "2001:db8::7"]) {
      const response = await fromPeer(address);
      expect(response.status).toBe(404);
    }
  });

  it("hides details from a local caller that arrived through the proxy", async () => {
    const response = await fromPeer("127.0.0.1", { "x-forwarded-for": "203.0.113.7" });
    expect(response.status).toBe(404);
  });

  it("requires an initial live probe, then skips redundant pool checkouts unless an outage, staleness, or clock rollback intervenes", async () => {
    let wallClock = 100_000;
    let monoClock = 1_000;
    const outage = new DatabaseOutage(
      () => wallClock,
      () => monoClock,
    );
    const $transaction = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("connection refused"), { code: "08001" }))
      .mockResolvedValue([0, [{ "?column?": 1 }]]);
    const prisma = {
      $transaction,
      $executeRaw: vi.fn(),
      $queryRaw: vi.fn(),
    } as unknown as PrismaClient;
    const health = healthRoutes(() => ({}), databaseProbe(prisma, outage));

    // Startup SQL diagnostics before the first /ready poll do not skip the initial live probe,
    // and a rejected probe does not trip the shared outage backoff used by background work.
    outage.querySucceeded();
    expect((await health.request("/ready")).status).toBe(503);
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(outage.unavailable).toBe(false);
    expect(outage.ready(30_000, 120_000)).toBe(true);

    // Once the first live probe succeeds, recent scoped SQL skips redundant pool checkouts.
    expect((await health.request("/ready")).status).toBe(200);
    expect($transaction).toHaveBeenCalledTimes(2);

    outage.querySucceeded();
    monoClock += DATABASE_RECENT_SUCCESS_MS - 1;
    expect((await health.request("/ready")).status).toBe(200);
    expect($transaction).toHaveBeenCalledTimes(2);

    // A wall-clock rollback does not extend the monotonic freshness window.
    wallClock -= 60_000;
    monoClock += 1;
    expect((await health.request("/ready")).status).toBe(200);
    expect($transaction).toHaveBeenCalledTimes(3);

    // A late RPC response calling succeeded() after a newer outage does not mask the next probe.
    outage.querySucceeded();
    monoClock += 100;
    outage.failed(Object.assign(new Error("connection refused"), { code: "08001" }), "test");
    monoClock += 100;
    outage.succeeded();
    expect((await health.request("/ready")).status).toBe(200);
    expect($transaction).toHaveBeenCalledTimes(4);
  });

  it("uses live query completions to avoid 503 while a probe is queued, unless an outage occurs", async () => {
    vi.useFakeTimers();
    try {
      let monoClock = 1_000;
      const outage = new DatabaseOutage(
        () => monoClock,
        () => monoClock,
      );
      const $transaction = vi
        .fn()
        .mockResolvedValueOnce([0, [{ "?column?": 1 }]])
        .mockImplementation(() => new Promise<never>(() => {}));
      const prisma = {
        $transaction,
        $executeRaw: vi.fn(),
        $queryRaw: vi.fn(),
      } as unknown as PrismaClient;
      const health = healthRoutes(() => ({}), databaseProbe(prisma, outage));

      // Establish initial readiness, then let freshness expire so the next poll queues a probe.
      expect((await health.request("/ready")).status).toBe(200);
      monoClock += DATABASE_RECENT_SUCCESS_MS;

      const queued = health.request("/ready");
      await vi.advanceTimersByTimeAsync(0);
      expect($transaction).toHaveBeenCalledTimes(2);

      // Live application SQL succeeds while the probe is still queued.
      outage.querySucceeded();
      expect((await health.request("/ready")).status).toBe(200);
      await vi.advanceTimersByTimeAsync(DATABASE_CHECK_TIMEOUT_MS);
      expect((await queued).status).toBe(200);

      // Once an outage is reported, the shortcut is disabled and polls fail at the deadline.
      monoClock += 100;
      outage.failed(Object.assign(new Error("connection refused"), { code: "08001" }), "test");
      const duringOutage = health.request("/ready");
      await vi.advanceTimersByTimeAsync(DATABASE_CHECK_TIMEOUT_MS);
      expect((await duringOutage).status).toBe(503);
      expect($transaction).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps readiness verified when a queued probe rejects on local pool saturation during live traffic, but revokes it on database errors", async () => {
    vi.useFakeTimers();
    try {
      let monoClock = 1_000;
      const outage = new DatabaseOutage(
        () => monoClock,
        () => monoClock,
      );
      const firstQueued = deferred<never>();
      const secondQueued = deferred<never>();
      const $transaction = vi
        .fn()
        .mockResolvedValueOnce([0, [{ "?column?": 1 }]])
        .mockReturnValueOnce(firstQueued.promise)
        .mockReturnValueOnce(secondQueued.promise)
        .mockResolvedValueOnce([0, [{ "?column?": 1 }]]);
      const prisma = {
        $transaction,
        $executeRaw: vi.fn(),
        $queryRaw: vi.fn(),
      } as unknown as PrismaClient;
      const health = healthRoutes(() => ({}), databaseProbe(prisma, outage));

      expect((await health.request("/ready")).status).toBe(200);
      monoClock += DATABASE_RECENT_SUCCESS_MS;

      // Queue a probe, then finish a live query so the poll tolerates the deadline and the
      // later pool checkout timeout does not revoke initial verification.
      const first = health.request("/ready");
      await vi.advanceTimersByTimeAsync(0);
      outage.querySucceeded();
      await vi.advanceTimersByTimeAsync(DATABASE_CHECK_TIMEOUT_MS);
      expect((await first).status).toBe(200);

      firstQueued.reject(new Error("timeout exceeded when trying to connect"));
      await vi.advanceTimersByTimeAsync(0);
      expect((await health.request("/ready")).status).toBe(200);
      expect($transaction).toHaveBeenCalledTimes(2);

      // A genuine database failure still revokes verification even if a live query succeeded
      // right before Postgres dropped, forcing the next poll to run a live probe.
      monoClock += DATABASE_RECENT_SUCCESS_MS;
      const second = health.request("/ready");
      await vi.advanceTimersByTimeAsync(0);
      outage.querySucceeded();
      secondQueued.reject(Object.assign(new Error("connection refused"), { code: "08001" }));
      expect((await second).status).toBe(503);
      expect((await health.request("/ready")).status).toBe(200);
      expect($transaction).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
