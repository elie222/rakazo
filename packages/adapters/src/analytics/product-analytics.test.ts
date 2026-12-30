import { AnalyticsEvent, AnalyticsScreenInput } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { runWithLogContext } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProductAnalytics } from "./product-analytics.js";

const env = {
  ANALYTICS_PROVIDER: "posthog",
  ANALYTICS_KEY: "fake-project-token",
  ANALYTICS_PSEUDONYM_SECRET: "fake-server-only-pseudonym-secret",
  ANALYTICS_HOST: "https://collector.example.test",
};
afterEach(() => vi.useRealTimers());

describe("content-free product analytics", () => {
  it("is off by default and rejects incomplete or unsafe configuration", () => {
    const fetch = vi.fn();
    for (const config of [
      {},
      { ...env, ANALYTICS_PROVIDER: "none" },
      { ...env, ANALYTICS_KEY: "" },
      { ...env, ANALYTICS_PSEUDONYM_SECRET: "" },
      { ...env, ANALYTICS_HOST: "http://collector.example.test" },
      { ...env, ANALYTICS_HOST: "https://user:password@collector.example.test" },
    ]) {
      expect(createProductAnalytics(config, fetch)).toBeUndefined();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("logs events locally for the emulator without a key or network", async () => {
    const fetch = vi.fn();
    const analytics = createProductAnalytics({ ANALYTICS_PROVIDER: "emulator" }, fetch)!;
    analytics.capture("internal-user-id", { name: "signed_in" });
    await analytics.flush();
    expect(fetch).not.toHaveBeenCalled();
    expect(
      createProductAnalytics({ ANALYTICS_PROVIDER: "emulator", NODE_ENV: "production" }, fetch),
    ).toBeUndefined();
  });

  it("reserves capacity for product events during a flood of anonymous reports", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const analytics = createProductAnalytics(env, fetch)!;
    for (let i = 0; i < 300; i++) analytics.capture(String(i), { name: "desktop_sso_completed" });
    analytics.capture("u", { name: "signed_in" });
    await analytics.flush();
    const { batch } = JSON.parse(fetch.mock.calls[0]![1].body);
    expect(batch[0].properties.source).toBe("desktop_client_report");
    expect(batch.at(-1).event).toBe("signed_in");
  });

  it("only exports validated client fields from the request that captured an event", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const analytics = createProductAnalytics(env, fetch)!;
    runWithLogContext(
      { "client.os": "windows", "client.app_version": "0.28.1", "user_agent.original": "private" },
      () => {
        analytics.capture("u1", {
          name: "model_connect_started",
          method: "oauth",
          appVersion: "0.1.0",
        });
      },
    );
    runWithLogContext({ "client.os": "private", "client.app_version": "private" }, () => {
      analytics.capture("u2", { name: "signed_in" });
    });
    analytics.capture("u3", { name: "signed_in" });
    await analytics.flush();
    const body = JSON.parse(fetch.mock.calls[0]![1].body);
    expect(body.batch[0].properties).toMatchObject({ os: "windows", appVersion: "0.28.1" });
    expect(JSON.stringify(body)).not.toContain("private");
    for (const event of body.batch.slice(1)) {
      expect(event.properties).not.toHaveProperty("os");
      expect(event.properties).not.toHaveProperty("appVersion");
    }
  });

  it("tags events with the variants of the running experiments", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const analytics = createProductAnalytics(env, fetch)!;
    analytics.capture("internal-user-id", { name: "signed_in" }, undefined, {
      "fixture-test": "variant",
    });
    await analytics.flush();
    const body = JSON.parse(fetch.mock.calls[0]![1].body);
    expect(body.batch[0].properties["$feature/fixture-test"]).toBe("variant");
  });

  it("only exports an allowlisted event and a pseudonymous identity", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const analytics = createProductAnalytics(env, fetch)!;
    const identity = { id: "internal-message-id", at: new Date("2026-01-01T00:00:00Z") };
    analytics.capture("internal-user-id", { name: "message_sent", trigger: "user" }, identity);
    // Even a caller bypassing TypeScript cannot smuggle content or a new event through.
    analytics.capture("internal-user-id", {
      name: "message_sent",
      trigger: "user",
      prompt: "private content",
    } as never);
    analytics.capture("internal-user-id", { name: "private event" } as never);
    expect(() =>
      analytics.capture(
        "internal-user-id",
        { name: "signed_in" },
        { id: "bad-date", at: new Date("invalid") },
      ),
    ).not.toThrow();
    await analytics.flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://collector.example.test/batch/");
    expect(init.redirect).toBe("error");
    const body = JSON.parse(init.body);
    expect(body.batch).toHaveLength(1);
    expect(body.batch[0]).toMatchObject({
      event: "message_sent",
      timestamp: identity.at.toISOString(),
      properties: {
        trigger: "user",
        source: "product",
        $geoip_disable: true,
        $process_person_profile: false,
      },
    });
    expect(body.batch[0].distinct_id).toMatch(/^product:[a-f0-9]{64}$/);
    expect(body.batch[0].uuid).toMatch(
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-a[a-f0-9]{3}-[a-f0-9]{12}$/,
    );
    expect(init.body).not.toContain("internal-user-id");
    expect(init.body).not.toContain("internal-message-id");
    expect(init.body).not.toContain("private content");
    analytics.capture("internal-user-id", { name: "message_sent", trigger: "user" }, identity);
    await analytics.flush();
    expect(JSON.parse(fetch.mock.calls[1]![1].body).batch[0]).toEqual(body.batch[0]);
  });

  it("sets only allowlisted person properties, on the same pseudonymous person", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null));
    const analytics = createProductAnalytics(env, fetch)!;
    analytics.capture("internal-user-id", { name: "signed_in" });
    analytics.setPersonProperties("internal-user-id", { billingCustomerId: "cus_fixture" });
    analytics.setPersonProperties("internal-user-id", {
      signupSurveyReason: "Automate inbox",
      signupSurveySource: "YouTube",
    });
    analytics.setPersonProperties("internal-user-id", {});
    analytics.setPersonProperties("internal-user-id", {
      billingCustomerId: "cus_fixture",
      email: "person@example.test",
    } as never);
    analytics.setPersonProperties("internal-user-id", { billingCustomerId: "person@example.test" });
    await analytics.flush();
    const [event, setBilling, setSurvey, ...rest] = JSON.parse(fetch.mock.calls[0]![1].body).batch;
    expect(rest).toEqual([]);
    expect(setBilling).toMatchObject({
      event: "$set",
      distinct_id: event.distinct_id,
      properties: { $set: { billingCustomerId: "cus_fixture" }, $geoip_disable: true },
    });
    expect(setBilling.properties).not.toHaveProperty("$process_person_profile");
    expect(setSurvey).toMatchObject({
      event: "$set",
      distinct_id: event.distinct_id,
      properties: {
        $set: { signupSurveyReason: "Automate inbox", signupSurveySource: "YouTube" },
        $geoip_disable: true,
      },
    });
  });

  it("links a validated anonymous visitor id to the same pseudonymous person", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null));
    const analytics = createProductAnalytics(env, fetch)!;
    const visitorId = "0196e5a2-3b7c-7f1e-9a4b-1234567890ab";
    analytics.capture("internal-user-id", { name: "account_created", surface: "web" });
    analytics.aliasVisitor?.("internal-user-id", visitorId);
    analytics.aliasVisitor?.("internal-user-id", "person@example.test");
    analytics.aliasVisitor?.("internal-user-id", "short");
    await analytics.flush();
    const [event, identify, ...rest] = JSON.parse(fetch.mock.calls[0]![1].body).batch;
    expect(rest).toEqual([]);
    expect(identify).toMatchObject({
      event: "$identify",
      distinct_id: event.distinct_id,
      properties: { $anon_distinct_id: visitorId, source: "product", $geoip_disable: true },
    });
    expect(identify.properties).not.toHaveProperty("$process_person_profile");
  });

  it("preserves identities across capture-token rotation without exporting its server secret", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null));
    const first = createProductAnalytics(env, fetch)!;
    const rotated = createProductAnalytics(
      { ...env, ANALYTICS_KEY: "rotated-fake-project-token" },
      fetch,
    )!;
    const identity = { id: "internal-event-id", at: new Date("2026-01-01T00:00:00Z") };
    first.capture("user-id", { name: "signed_in" }, identity);
    rotated.capture("user-id", { name: "signed_in" }, identity);
    await first.flush();
    await rotated.flush();
    const bodies = fetch.mock.calls.map((call) => JSON.parse(call[1].body));
    expect(bodies[0].api_key).not.toBe(bodies[1].api_key);
    expect(bodies[0].batch).toEqual(bodies[1].batch);
    for (const call of fetch.mock.calls)
      expect(call[1].body).not.toContain(env.ANALYTICS_PSEUDONYM_SECRET);
  });

  it("bounds queued events and contains collector failures", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("private collector response"));
    const analytics = createProductAnalytics(env, fetch)!;
    for (let i = 0; i < 300; i++) analytics.capture("user-id", { name: "signed_in" });
    await expect(analytics.flush()).resolves.toBeUndefined();
    expect(JSON.parse(fetch.mock.calls[0]![1].body).batch).toHaveLength(256);
  });

  it("delivers without a product request awaiting the collector", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValue(new Response(null));
    const analytics = createProductAnalytics(env, fetch)!;
    analytics.capture("user-id", { name: "screen_viewed", screen: "chat", surface: "ios" });
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    await analytics.flush();
  });

  it("rejects URLs, identity fields, content, and unknown screens at the client boundary", () => {
    for (const screen of ["/app/private-id", "private title", "https://example.test"]) {
      expect(AnalyticsScreenInput.safeParse({ screen, surface: "web" }).success).toBe(false);
    }
    for (const key of ["email", "userId", "url", "text", "prompt", "properties"]) {
      expect(
        AnalyticsScreenInput.safeParse({ screen: "chat", surface: "web", [key]: "private" })
          .success,
      ).toBe(false);
    }
    expect(
      AnalyticsEvent.safeParse({
        name: "run_failed",
        trigger: "user",
        failure: "private provider error",
      }).success,
    ).toBe(false);
    expect(
      AnalyticsEvent.safeParse({
        name: "run_failed",
        trigger: "user",
        errorKind: "Invalid API key sk-private",
      }).success,
    ).toBe(false);
    for (const provider of ["https://private.example.test/v1", "My Gateway", ""]) {
      expect(
        AnalyticsEvent.safeParse({ name: "model_connected", method: "compatible", provider })
          .success,
      ).toBe(false);
    }
    expect(
      AnalyticsEvent.safeParse({ name: "model_connected", method: "api_key", provider: "openai" })
        .success,
    ).toBe(true);
    for (const app of ["Work Gmail", "user@rakazo.test", ""]) {
      expect(AnalyticsEvent.safeParse({ name: "tool_connected", app }).success).toBe(false);
    }
    expect(AnalyticsEvent.safeParse({ name: "tool_connected", app: "gmail" }).success).toBe(true);
    expect(
      AnalyticsEvent.safeParse({ name: "tool_connected", displayName: "Work Gmail" }).success,
    ).toBe(false);
  });

  it("waits for a second queued batch when multiple flushes overlap", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const analytics = createProductAnalytics(env, fetch)!;

    analytics.capture("u1", { name: "signed_in" });
    const flush1 = analytics.flush();
    expect(fetch).toHaveBeenCalledTimes(1);

    analytics.capture("u2", { name: "signed_in" });
    const flush2 = analytics.flush();
    let flush3Done = false;
    const flush3 = analytics.flush().then(() => {
      flush3Done = true;
    });

    first.resolve(new Response(null, { status: 200 }));
    await flush1;
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(flush3Done).toBe(false);

    second.resolve(new Response(null, { status: 200 }));
    await Promise.all([flush2, flush3]);
    expect(flush3Done).toBe(true);
  });
});
