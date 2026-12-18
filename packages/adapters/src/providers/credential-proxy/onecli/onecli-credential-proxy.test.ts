import type { AdapterContext } from "@rakazo/adapter-kit";
import {
  CredentialProxyPaused,
  CredentialProxyRefused,
  CredentialProxySignUpEnded,
  CredentialProxyWrongKind,
} from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCredentialProxyProvider } from "../../../credential-proxy/credential-proxy-factory.js";

const TOKEN = "oc_agent_fakesessiontoken";
const API = "https://onecli.example.test";
const context = { signal: new AbortController().signal } as AdapterContext;

function provider() {
  const proxy = createCredentialProxyProvider({
    CREDENTIAL_PROXY_PROVIDER: "onecli",
    CREDENTIAL_PROXY_BASE_URL: API,
  });
  if (!proxy) throw new Error("expected a provider");
  return proxy;
}

const ended = (reason: CredentialProxySignUpEnded["reason"]) => (error: unknown) =>
  error instanceof CredentialProxySignUpEnded && error.reason === reason;

const apiError = (status: number, code: string) =>
  Response.json({ error: { code, message: code } }, { status });

/** Serves the OneCLI calls the adapter makes, by method and path, and records each request. */
function serve(routes: Record<string, () => Response>) {
  const requests: { route: string; init?: RequestInit }[] = [];
  const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const route = `${init?.method ?? "GET"} ${new URL(url).pathname}`;
    requests.push({ route, init });
    const answer = routes[route];
    if (!answer) throw new Error(`unexpected ${route}`);
    return answer();
  });
  vi.stubGlobal("fetch", fetch);
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("credential proxy settings", () => {
  it("is off unless a known provider is named", () => {
    expect(createCredentialProxyProvider({})).toBeUndefined();
    expect(createCredentialProxyProvider({ CREDENTIAL_PROXY_PROVIDER: " disabled " })).toBe(
      undefined,
    );
    expect(() => createCredentialProxyProvider({ CREDENTIAL_PROXY_PROVIDER: "other" })).toThrow(
      "Unknown credential proxy provider",
    );
    expect(provider()).toMatchObject({
      id: "onecli",
      credentialName: "onecli-agent-credential",
    });
  });
});

describe("OneCLI sessions", () => {
  const live = (expiresAt: string | null) => () =>
    Response.json({
      id: "session_1",
      name: "Researcher",
      vault: { id: "vault_1", name: "Work" },
      gateway: { scheme: "https", address: "gateway.example.test:443" },
      expiresAt,
    });

  it("builds the proxy environment from the agent session's gateway, and a setup that skips once done", async () => {
    const requests = serve({ "GET /v2/agent-sessions/me": live(null) });
    const session = await provider().session(TOKEN, context);
    expect(session.env).toMatchObject({
      HTTPS_PROXY: `https://x:${TOKEN}@gateway.example.test:443`,
    });
    // OneCLI's own names, for its CLI in the sandbox, are defaults the vault can override.
    expect(Object.keys(session.env).filter((key) => key.startsWith("ONECLI_"))).toEqual([]);
    expect(session.defaultEnv).toMatchObject({ ONECLI_AGENT_TOKEN: TOKEN, ONECLI_API_HOST: API });
    // An owner's own OneCLI settings, such as their key, have the same prefix.
    expect(session.defaultEnvPrefix).toBe("ONECLI_");
    expect(session.env.NO_PROXY?.split(",")).toContain("onecli.example.test");
    expect(session.setupCommand).toMatch(/^test -s "\$SSL_CERT_FILE" \|\| \{ .+; \}$/);
    expect(session.expiresAt).toBeNull();
    expect(requests).toHaveLength(1);
    expect(new Headers(requests[0]?.init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("answers when a session with an end stops", async () => {
    const ends = new Date(Date.now() + 60 * 60_000).toISOString();
    serve({ "GET /v2/agent-sessions/me": live(ends) });
    expect((await provider().session(TOKEN, context)).expiresAt).toEqual(new Date(ends));
  });

  it("refuses an API key or an auth key without sending it, and a session that is over", async () => {
    const requests = serve({ "GET /v2/agent-sessions/me": () => apiError(401, "session_over") });
    for (const key of ["oc_key_fakemanagingkey", "oc_auth_fakeidentitykey"]) {
      // Another kind of key, which a new connection must not replace.
      await expect(provider().session(key, context)).rejects.toBeInstanceOf(
        CredentialProxyWrongKind,
      );
    }
    expect(requests).toEqual([]);
    // An ended session is refused as one that a new connection replaces.
    await expect(provider().session(TOKEN, context)).rejects.toSatisfy(
      (error) =>
        error instanceof CredentialProxyRefused && !(error instanceof CredentialProxyWrongKind),
    );
  });

  it("tells a paused session, which works again by itself, from one that is over", async () => {
    serve({ "GET /v2/agent-sessions/me": () => apiError(401, "session_paused") });
    await expect(provider().session(TOKEN, context)).rejects.toBeInstanceOf(CredentialProxyPaused);
  });
});

describe("OneCLI session requests", () => {
  const started = () =>
    Response.json(
      {
        id: "request_1",
        pollToken: "fake-poll-token",
        userCode: "ABCD-EFGH",
        verificationUrl: "https://app.example.test/start-session",
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        interval: 1,
      },
      { status: 201 },
    );
  const approved = (expiresAt: string | null = null) =>
    Response.json({
      id: "session_1",
      name: "Researcher",
      vaultId: "vault_1",
      vault: { id: "vault_1", name: "Work" },
      kind: "rakazo",
      provider: null,
      runtime: null,
      status: "live",
      startedBy: { kind: "user", name: "Owner" },
      serviceCount: 1,
      services: [],
      createdAt: new Date().toISOString(),
      expiresAt,
      endedAt: null,
      lastUsedAt: null,
      gateway: { scheme: "https", address: "gateway.example.test:443" },
      token: TOKEN,
    });

  it("names the session after the bot and answers its token and end once approved", async () => {
    vi.useFakeTimers();
    const ends = "2026-12-16T12:00:00.000Z";
    const requests = serve({
      "POST /v2/agent-session-requests": started,
      "POST /v2/agent-session-requests/request_1/token": () => approved(ends),
    });
    // Tabs become spaces; a zero-width joiner, which OneCLI refuses, is dropped.
    const name = `  ${"Bot\tna\u200Dme ".repeat(10)}`;
    const signUp = await provider().signUp({ name }, context);
    expect(signUp).toMatchObject({ userCode: "ABCD-EFGH" });
    const answer = signUp.wait(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await answer).toEqual({ credential: TOKEN, expiresAt: new Date(ends) });
    const body = JSON.parse(String(requests[0]?.init?.body));
    expect(body).toEqual({ name: expect.stringMatching(/^Bot name Bot/), kind: "rakazo" });
    expect(body.name).toHaveLength(64);
  });

  it("sends no session request once the run is cancelled", async () => {
    const requests = serve({ "POST /v2/agent-session-requests": started });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      provider().signUp({ name: "Researcher" }, { signal: cancelled.signal } as AdapterContext),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toEqual([]);
  });

  it("cuts a long name between characters, within OneCLI's limit", async () => {
    const requests = serve({ "POST /v2/agent-session-requests": started });
    await provider().signUp({ name: "🤖".repeat(40) }, context);
    expect(JSON.parse(String(requests[0]?.init?.body)).name).toBe("🤖".repeat(32));
  });

  it("answers no end for a session that runs until someone ends it", async () => {
    vi.useFakeTimers();
    serve({
      "POST /v2/agent-session-requests": started,
      "POST /v2/agent-session-requests/request_1/token": () => approved(null),
    });
    const answer = (await provider().signUp({ name: "Researcher" }, context)).wait(
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await answer).toEqual({ credential: TOKEN, expiresAt: null });
  });

  it("ends when the person refuses, and leaves a cancelled wait as cancelled", async () => {
    vi.useFakeTimers();
    serve({
      "POST /v2/agent-session-requests": started,
      "POST /v2/agent-session-requests/request_1/token": () => apiError(400, "access_denied"),
    });
    const refused = (await provider().signUp({ name: "Researcher" }, context)).wait(
      new AbortController().signal,
    );
    const denied = expect(refused).rejects.toSatisfy(ended("denied"));
    await vi.advanceTimersByTimeAsync(1_000);
    await denied;

    const stop = new AbortController();
    const cancelled = (await provider().signUp({ name: "Researcher" }, context)).wait(stop.signal);
    stop.abort(new Error("stopping"));
    await expect(cancelled).rejects.toThrow("stopping");
  });

  it("keeps waiting after OneCLI could not be reached, and ends once its time is over", async () => {
    vi.useFakeTimers();
    let polls = 0;
    serve({
      "POST /v2/agent-session-requests": started,
      "POST /v2/agent-session-requests/request_1/token": () => {
        polls += 1;
        if (polls === 1) throw new TypeError("fetch failed");
        return polls === 2 ? approved() : apiError(400, "authorization_pending");
      },
    });
    const signUp = await provider().signUp({ name: "Researcher" }, context);
    const blip = signUp.wait(new AbortController().signal);
    const failed = expect(blip).rejects.toThrow("Could not reach");
    await vi.advanceTimersByTimeAsync(1_000);
    await failed;
    const answer = signUp.wait(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await answer).toMatchObject({ credential: TOKEN });

    const pending = await provider().signUp({ name: "Researcher" }, context);
    const over = expect(pending.wait(new AbortController().signal)).rejects.toSatisfy(
      ended("expired"),
    );
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    await over;
  });
});
