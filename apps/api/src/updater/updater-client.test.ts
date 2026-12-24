import { OFFICIAL_REPO_URL } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { createUpdaterClient } from "./updater-client.js";

describe("createUpdaterClient", () => {
  it("reports unavailable and refuses check/apply when unconfigured", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = createUpdaterClient({
      updaterUrl: undefined,
      updaterToken: undefined,
      revision: "abc1234",
      fetch: fetchMock,
    });

    await expect(client.status()).resolves.toEqual({
      available: false,
      running: false,
      currentTag: null,
      previousTag: null,
      revision: "abc1234",
      lastRun: null,
    });
    await expect(client.check()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(client.apply()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("proxies status, check, and async apply for official main with the bearer token", async () => {
    const calls: Array<{ url: string; method?: string; auth: string | null; body?: unknown }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method,
        auth: headers.get("authorization"),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      if (url.endsWith("/state")) {
        return new Response(
          JSON.stringify({
            running: false,
            currentTag: "sha-1111111111111111111111111111111111111111",
            previousTag: "v0.17.0",
            lastRun: null,
            capabilities: { mainChannel: true, asyncApply: true },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/plan")) {
        return new Response(
          JSON.stringify({
            upToDate: false,
            currentTag: "sha-1111111111111111111111111111111111111111",
            targetTag: "sha-2222222222222222222222222222222222222222",
            targetCommit: "2222222222222222222222222222222222222222",
            reason: "Official repository; pulls published images. Latest main build: 2222222.",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ started: true }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createUpdaterClient({
      updaterUrl: "http://updater:7092/",
      updaterToken: "fake-updater-token-00000000000000000000",
      revision: "1111111111111111111111111111111111111111",
      fetch: fetchMock,
    });

    await expect(client.status()).resolves.toMatchObject({
      available: true,
      running: false,
      currentTag: "sha-1111111111111111111111111111111111111111",
      previousTag: "v0.17.0",
      revision: "1111111111111111111111111111111111111111",
    });
    await expect(client.check()).resolves.toMatchObject({
      upToDate: false,
      targetTag: "sha-2222222222222222222222222222222222222222",
      targetCommit: "2222222222222222222222222222222222222222",
    });
    await expect(client.apply()).resolves.toEqual({ started: true });

    expect(calls).toEqual([
      {
        url: "http://updater:7092/state",
        method: "GET",
        auth: "Bearer fake-updater-token-00000000000000000000",
        body: undefined,
      },
      {
        url: "http://updater:7092/state",
        method: "GET",
        auth: "Bearer fake-updater-token-00000000000000000000",
        body: undefined,
      },
      {
        url: "http://updater:7092/plan",
        method: "POST",
        auth: "Bearer fake-updater-token-00000000000000000000",
        body: { repoUrl: OFFICIAL_REPO_URL, branch: "main", channel: "main" },
      },
      {
        url: "http://updater:7092/state",
        method: "GET",
        auth: "Bearer fake-updater-token-00000000000000000000",
        body: undefined,
      },
      {
        url: "http://updater:7092/apply?async=1",
        method: "POST",
        auth: "Bearer fake-updater-token-00000000000000000000",
        body: { repoUrl: OFFICIAL_REPO_URL, branch: "main", channel: "main" },
      },
    ]);
  });

  it("refuses older updater sidecars that do not advertise mainChannel and asyncApply", async () => {
    const client = createUpdaterClient({
      updaterUrl: "http://updater:7092",
      updaterToken: "fake-updater-token-00000000000000000000",
      revision: undefined,
      fetch: async () =>
        new Response(
          JSON.stringify({
            running: false,
            currentTag: "v0.17.0",
            previousTag: null,
            lastRun: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    await expect(client.status()).resolves.toMatchObject({ available: false });
    await expect(client.check()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(client.apply()).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("maps sidecar 400 refusals to BAD_REQUEST and network failures to unavailable/BAD_GATEWAY", async () => {
    const refusingClient = createUpdaterClient({
      updaterUrl: "http://updater:7092",
      updaterToken: "fake-updater-token-00000000000000000000",
      revision: undefined,
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/state")) {
          return new Response(
            JSON.stringify({
              running: false,
              currentTag: "v0.17.0",
              previousTag: null,
              lastRun: null,
              capabilities: { mainChannel: true, asyncApply: true },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "An update is already running." }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await expect(refusingClient.apply()).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "An update is already running.",
    });

    const unreachableClient = createUpdaterClient({
      updaterUrl: "http://updater:7092",
      updaterToken: "fake-updater-token-00000000000000000000",
      revision: undefined,
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(unreachableClient.status()).resolves.toMatchObject({ available: false });

    const unreadableEnvClient = createUpdaterClient({
      updaterUrl: "http://updater:7092",
      updaterToken: "fake-updater-token-00000000000000000000",
      revision: undefined,
      fetch: async () =>
        new Response(JSON.stringify({ error: "Could not read the deployment environment file." }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(unreadableEnvClient.status()).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Could not read the deployment environment file.",
    });
    await expect(unreachableClient.check()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  });
});
