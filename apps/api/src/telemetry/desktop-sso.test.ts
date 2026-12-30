import { CLIENT_BUILD_HEADER, DESKTOP_SSO_EVENT_PATH, MOBILE_APP_HEADER } from "@rakazo/contracts";
import { createLogger, createTestSink } from "@rakazo/logging";
import { requestLogging } from "@rakazo/logging/hono";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { clientSurfaceLogging } from "../http/client-build.js";
import { desktopSsoRoutes } from "./desktop-sso.js";

it("records anonymous desktop stages with the installed version even when serving a newer web build", async () => {
  const sink = createTestSink();
  const app = new Hono();
  app.use("*", requestLogging(createLogger({ service: "rakazo-api", sinks: [sink] })));
  app.use("*", clientSurfaceLogging());
  app.route("/", desktopSsoRoutes());
  const post = (data: object) =>
    app.request(DESKTOP_SSO_EVENT_PATH, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Rakazo/0.28.1 Chrome/148 Electron/45.2.3",
        [CLIENT_BUILD_HEADER]: "web/20261213000100",
      },
      body: JSON.stringify(data),
    });
  const report = {
    at: Date.now(),
    name: "desktop_sso_started",
    attempt: "d3e24078-0cc3-4911-a2ce-24a738d89799",
  };
  expect((await post(report)).status).toBe(204);
  expect(sink.events[0]).toMatchObject({
    "client.os": "windows",
    "client.app_version": "0.28.1",
    "desktop.sso.event": report.name,
    "desktop.sso.observed_at": report.at,
    "desktop.sso.attempt": report.attempt,
  });
  expect((await post({ ...report, code: "private" })).status).toBe(400);
  expect((await post({ ...report, code: "x".repeat(256) })).status).toBe(413);
  expect((await post({ ...report, name: "signed_in" })).status).toBe(400);
  expect((await post({ ...report, attempt: "private" })).status).toBe(400);
  expect(sink.events.slice(1).every((event) => !("desktop.sso.event" in event))).toBe(true);
  expect(JSON.stringify(sink.events)).not.toContain("private");
});

it("distinguishes the native version from a mobile bundle and falls back to web builds in browsers", async () => {
  const sink = createTestSink();
  const app = new Hono();
  app.use("*", requestLogging(createLogger({ service: "rakazo-api", sinks: [sink] })));
  app.use("*", clientSurfaceLogging());
  app.get("/", (c) => c.body(null, 204));
  await app.request("/", {
    headers: {
      [CLIENT_BUILD_HEADER]: "mobile/20261213000100",
      [MOBILE_APP_HEADER]: "ios/1.2.3+abcdef12",
    },
  });
  await app.request("/", {
    headers: {
      [CLIENT_BUILD_HEADER]: "web/20261213000100",
      "user-agent": "Mozilla/5.0 (Linux; Android 13)",
    },
  });
  expect(sink.events[0]).toMatchObject({
    "client.os": "ios",
    "client.app_version": "1.2.3+abcdef12",
  });
  await app.request("/", {
    headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X) Mobile/15E148" },
  });
  expect(sink.events[2]).toMatchObject({ "client.os": "ios" });
  await app.request("/", { headers: { [MOBILE_APP_HEADER]: "android" } });
  expect(sink.events[3]).toMatchObject({ "client.os": "android" });
  expect(sink.events[3]).not.toHaveProperty("client.app_version");
  for (const version of ["0.2.0-beta.1", "unknown"]) {
    await app.request("/", {
      headers: {
        "user-agent": `Rakazo/${version} Electron/45.2.3`,
        [CLIENT_BUILD_HEADER]: "web/20261213000100",
      },
    });
  }
  expect(sink.events[4]).toMatchObject({ "client.app_version": "0.2.0-beta.1" });
  expect(sink.events[5]).not.toHaveProperty("client.app_version");
  expect(sink.events[1]).toMatchObject({
    "client.os": "android",
    "client.app_version": "20261213000100",
  });
});

it("cancels an unfinished sign-in report at the body deadline", async () => {
  vi.useFakeTimers();
  try {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
      },
      cancel,
    });
    const response = desktopSsoRoutes().request(DESKTOP_SSO_EVENT_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await response).status).toBe(408);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
