import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { runWithLogContext } from "./context.js";
import { logRouteMiss, markExpectedFailure, requestLogging } from "./hono.js";
import { outgoingCorrelationHeaders, parseTraceparent } from "./index.js";
import { createLogger } from "./logger.js";
import { createTestSink } from "./test-sink.js";
import type { Logger } from "./types.js";

function appWith(logger: Logger) {
  const app = new Hono();
  app.use("*", requestLogging(logger));
  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/items/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/fail", () => {
    throw new Error("boom");
  });
  app.get("/bad", (c) => c.json({ error: "nope" }, 400));
  app.get("/crash", (c) => c.json({ error: "down" }, 500));
  app.get("/outage", (c) => {
    markExpectedFailure();
    return c.json({ error: "provider down" }, 503);
  });
  return app;
}

describe("hono request logging", () => {
  it("validates or generates request ids and returns them", async () => {
    const sink = createTestSink();
    const logger = createLogger({ service: "rakazo-api", sinks: [sink] });
    const app = appWith(logger);
    const generated = await app.request("/health");
    expect(generated.headers.get("x-request-id")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    const kept = await app.request("/health", { headers: { "x-request-id": "req-keep.1" } });
    expect(kept.headers.get("x-request-id")).toBe("req-keep.1");

    const rejected = await app.request("/health", { headers: { "x-request-id": "bad id\n" } });
    expect(rejected.headers.get("x-request-id")).not.toBe("bad id\n");
  });

  it("accepts valid traceparent headers and generates a child span", async () => {
    const sink = createTestSink();
    const logger = createLogger({ service: "rakazo-api", sinks: [sink] });
    const app = appWith(logger);
    const traceId = "a".repeat(32);
    const parent = "b".repeat(16);
    const response = await app.request("/health", {
      headers: { traceparent: `00-${traceId}-${parent}-01` },
    });
    const outgoing = parseTraceparent(response.headers.get("traceparent") ?? undefined);
    expect(outgoing?.traceId).toBe(traceId);
    expect(outgoing?.spanId).not.toBe(parent);
    expect(sink.events[0]).toMatchObject({
      "trace.id": traceId,
      "parent.span.id": parent,
    });
  });

  it("normalizes matched routes and records duration", async () => {
    const sink = createTestSink();
    const logger = createLogger({ service: "rakazo-api", sinks: [sink] });
    const app = appWith(logger);
    await app.request("/items/abc?secret=1");
    expect(sink.events[0]).toMatchObject({
      message: "http.request.completed",
      "http.method": "GET",
      "http.route": "/items/:id",
      "http.status": 200,
    });
    expect(typeof sink.events[0]?.["http.duration_ms"]).toBe("number");
    expect(JSON.stringify(sink.events[0])).not.toContain("secret=1");
  });

  it("keeps unmatched requests traceable without logging the supplied path", async () => {
    const sink = createTestSink();
    const app = appWith(createLogger({ service: "rakazo-api", sinks: [sink] }));
    app.use("*", logRouteMiss);
    const response = await app.request("/unknown/private-segment?token=private-query");
    expect(sink.events[0]).toMatchObject({
      level: "warn",
      "http.route": "unmatched",
      "http.method": "GET",
      "http.status": 404,
      "request.id": response.headers.get("x-request-id"),
      "trace.id": expect.any(String),
      "http.duration_ms": expect.any(Number),
    });
    expect(JSON.stringify(sink.events)).not.toContain("private-");
  });

  it("retains the endpoint template when the handler explicitly calls notFound", async () => {
    const sink = createTestSink();
    const app = appWith(createLogger({ service: "rakazo-api", sinks: [sink] }));
    app.get("/optional/:id", (c) => c.notFound());
    app.use("*", logRouteMiss);
    await app.request("/optional/private-segment");
    expect(sink.events[0]).toMatchObject({ "http.route": "/optional/:id", "http.status": 404 });
    expect(sink.events[0]).not.toHaveProperty("http.route_prefix");
    expect(JSON.stringify(sink.events)).not.toContain("private-segment");
  });

  it("lets a webhook registered after the logging middleware handle its request", async () => {
    const sink = createTestSink();
    const app = appWith(createLogger({ service: "rakazo-api", sinks: [sink] }));
    app.use("*", logRouteMiss);
    app.post("/calls/:id", (c) => c.body(null, 204));
    const response = await app.request("/calls/private-segment", { method: "POST" });
    expect(response.status).toBe(204);
    expect(sink.events[0]).toMatchObject({ "http.route": "/calls/:id", "http.status": 204 });
    expect(sink.events[0]).not.toHaveProperty("http.route_prefix");
    expect(JSON.stringify(sink.events)).not.toContain("private-segment");
  });

  it("logs a method miss after exact-path middleware as unmatched", async () => {
    const sink = createTestSink();
    const app = appWith(createLogger({ service: "rakazo-api", sinks: [sink] }));
    app.use("/models", (_, next) => next());
    app.get("/models", (c) => c.json([]));
    app.use("*", logRouteMiss);
    await app.request("/models", { method: "POST" });
    expect(sink.events[0]).toMatchObject({
      "http.route": "unmatched",
      "http.route_prefix": "/models",
      "http.status": 404,
    });
  });

  it("distinguishes a routing miss from a wildcard handler returning its own 404", async () => {
    const sink = createTestSink();
    const app = appWith(createLogger({ service: "rakazo-api", sinks: [sink] }));
    app.use("/rpc/*", async (c, next) =>
      c.req.method === "POST" ? c.json({ error: "missing" }, 404) : next(),
    );
    app.use("*", logRouteMiss);
    await app.request("/rpc/private-segment");
    await app.request("/rpc/private-segment", { method: "POST" });
    expect(sink.events[0]).toMatchObject({
      "http.route": "unmatched",
      "http.route_prefix": "/rpc/*",
      "http.status": 404,
    });
    expect(sink.events[1]).toMatchObject({ "http.route": "/rpc/*", "http.status": 404 });
    expect(JSON.stringify(sink.events)).not.toContain("private-segment");
  });

  it("uses info, warn, and error by status class", async () => {
    const sink = createTestSink();
    const logger = createLogger({ service: "rakazo-api", sinks: [sink] });
    const app = appWith(logger);
    await app.request("/health");
    await app.request("/bad");
    await app.request("/crash");
    expect(sink.events.map((event) => event.level)).toEqual(["info", "warn", "error"]);
  });

  it("warns for a 5xx the disconnected client never received", async () => {
    const sink = createTestSink();
    const logger = createLogger({ service: "rakazo-api", sinks: [sink] });
    const client = new AbortController();
    const app = new Hono();
    app.use("*", requestLogging(logger));
    app.get("/gone", (c) => {
      client.abort();
      return c.json({ error: "down" }, 500);
    });
    await app.request(new Request("http://localhost/gone", { signal: client.signal }));
    expect(sink.events[0]).toMatchObject({ level: "warn", "http.status": 500 });
  });

  it("isolates concurrent requests", async () => {
    const sink = createTestSink();
    const logger = createLogger({ service: "rakazo-api", sinks: [sink] });
    const app = new Hono();
    app.use("*", requestLogging(logger));
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    app.get("/hold", async (c) => {
      started += 1;
      if (started === 1) await hold;
      return c.json({ id: c.req.header("x-request-id") });
    });
    const first = app.request("/hold", { headers: { "x-request-id": "req-a" } });
    await Promise.resolve();
    const second = app.request("/hold", { headers: { "x-request-id": "req-b" } });
    await Promise.resolve();
    release();
    await Promise.all([first, second]);
    const completed = sink.events.filter((event) => event.message === "http.request.completed");
    expect(completed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ "request.id": "req-a" }),
        expect.objectContaining({ "request.id": "req-b" }),
      ]),
    );
  });

  it("completes an expected 5xx as a warning", async () => {
    const sink = createTestSink();
    const app = appWith(createLogger({ service: "rakazo-api", sinks: [sink] }));
    expect((await app.request("/outage")).status).toBe(503);
    expect((await app.request("/crash")).status).toBe(500);
    expect(sink.events.map((event) => [event.level, event["http.route"]])).toEqual([
      ["warn", "/outage"],
      ["error", "/crash"],
    ]);
  });

  it("reports handler exceptions as failed requests", async () => {
    const sink = createTestSink();
    const logger = createLogger({ service: "rakazo-api", sinks: [sink] });
    const app = appWith(logger);
    const response = await app.request("/fail");
    expect(response.status).toBe(500);
    expect(sink.events.some((event) => event.message === "http.request.failed")).toBe(true);
    expect(
      sink.events.some(
        (event) => event.message === "http.request.completed" && event.level === "error",
      ),
    ).toBe(true);
  });
});

describe("outgoing correlation headers", () => {
  it("keeps the trace id and issues a new request and span", () => {
    const headers = runWithLogContext(
      { "trace.id": "c".repeat(32), "span.id": "d".repeat(16), "request.id": "origin" },
      () => outgoingCorrelationHeaders(),
    );
    const parsed = parseTraceparent(headers.traceparent);
    expect(parsed?.traceId).toBe("c".repeat(32));
    expect(parsed?.spanId).not.toBe("d".repeat(16));
    expect(headers["x-request-id"]).not.toBe("origin");
  });
});
