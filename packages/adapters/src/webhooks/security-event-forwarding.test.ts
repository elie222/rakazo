import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSecurityEventForwarder,
  securityEventForwardingConfig,
  UNAUDITED_SECURITY_EVENT_TYPES,
} from "./security-event-forwarding.js";

const T0 = new Date("2026-10-30T12:00:00.000Z");

function securityEvent(
  id: string,
  minutesAgo: number,
  overrides: Partial<{ type: string; spaceId: string | null }> = {},
) {
  return {
    id,
    type: overrides.type ?? "auth.sign_in.failed",
    userId: null,
    spaceId: overrides.spaceId ?? null,
    ip: "203.0.113.10",
    userAgent: "TestAgent/1.0",
    metadata: { reason: "bad_password" },
    createdAt: new Date(T0.getTime() - minutesAgo * 60_000),
  };
}

function fakeDb(rows: ReturnType<typeof securityEvent>[]) {
  const state = {
    id: "default",
    lastCreatedAt: null as Date | null,
    lastEventId: null as string | null,
    failures: 0,
    nextAttemptAt: null as Date | null,
    updatedAt: T0,
  };
  return {
    state,
    securityEventForwarding: {
      upsert: vi.fn(async () => ({ ...state })),
      update: vi.fn(async ({ data }: { data: Partial<typeof state> }) =>
        Object.assign(state, data),
      ),
    },
    securityEvent: {
      findMany: vi.fn(async ({ where }: { where: { createdAt: { lt: Date } } }) =>
        rows.filter(
          (row) =>
            row.createdAt < where.createdAt.lt &&
            (row.spaceId === null ||
              (UNAUDITED_SECURITY_EVENT_TYPES as readonly string[]).includes(row.type)) &&
            (!state.lastCreatedAt ||
              row.createdAt > state.lastCreatedAt ||
              (row.createdAt.getTime() === state.lastCreatedAt.getTime() &&
                row.id > state.lastEventId!)),
        ),
      ),
    },
  };
}

beforeEach(() => {
  installLogger(
    createLogger({ service: "rakazo-worker", sinks: [createTestSink()], level: "debug" }),
  );
});

describe("security event forwarding", () => {
  it("posts settled unaudited security events as JSON Lines and moves the cursor past them", async () => {
    const db = fakeDb([
      securityEvent("a", 5),
      securityEvent("b", 4, { type: "egress.refused", spaceId: "space-1" }),
      securityEvent("c", 3, { type: "credential.created", spaceId: "space-1" }),
      securityEvent("d", 0),
    ]);
    const fetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(null, { status: 202 }),
    );

    await createSecurityEventForwarder(
      db as never,
      { url: "https://siem.example.test/security", authorization: "Bearer fake-token" },
      { fetch: fetch as typeof globalThis.fetch, now: () => T0 },
    )();

    expect(fetch).toHaveBeenCalledTimes(1);
    const [, init] = fetch.mock.calls[0]!;
    expect(init?.headers).toMatchObject({
      "content-type": "application/x-ndjson",
      authorization: "Bearer fake-token",
    });
    const lines = String(init?.body)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: string; type: string });
    expect(lines.map((line) => line.id)).toEqual(["a", "b"]);
    expect(db.state).toMatchObject({ lastEventId: "b", failures: 0, nextAttemptAt: null });
  });

  it("keeps the cursor and backs off after a failed delivery, then resets on success", async () => {
    const db = fakeDb([securityEvent("a", 5)]);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    let now = T0;
    const forward = createSecurityEventForwarder(
      db as never,
      { url: "https://siem.example.test/security" },
      { fetch, now: () => now },
    );

    await forward();
    expect(db.state.lastEventId).toBeNull();
    expect(db.state.failures).toBe(1);
    expect(db.state.nextAttemptAt).toEqual(new Date(T0.getTime() + 30_000));

    // Inside backoff window: skipped.
    now = new Date(T0.getTime() + 10_000);
    await forward();
    expect(fetch).toHaveBeenCalledTimes(1);

    // After backoff expires: retries and advances cursor.
    now = new Date(T0.getTime() + 30_000);
    await forward();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(db.state).toMatchObject({ lastEventId: "a", failures: 0, nextAttemptAt: null });
  });

  it("accepts only https receivers, except on loopback", () => {
    expect(() =>
      securityEventForwardingConfig({ SECURITY_EVENT_WEBHOOK_URL: "http://siem.example.test" }),
    ).toThrow(/https/);
    expect(
      securityEventForwardingConfig({ SECURITY_EVENT_WEBHOOK_URL: "http://127.0.0.1:9000/in" })
        .webhook,
    ).toEqual({ url: "http://127.0.0.1:9000/in" });
    expect(securityEventForwardingConfig({ SECURITY_EVENT_RETENTION_DAYS: "30" })).toEqual({
      retentionDays: 30,
    });
  });
});
