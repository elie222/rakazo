import type { AdapterContext } from "@rakazo/adapter-kit";
import { CredentialProxyRefused, CredentialProxySignUpEnded } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCredentialProxyProvider } from "../../../credential-proxy/credential-proxy-factory.js";

const CREDENTIAL = "oc_agent_fakecredential";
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
  it("builds the proxy environment from the agent's gateway, and a setup that skips once done", async () => {
    const requests = serve({
      "GET /v2/agents/me": () =>
        Response.json({
          id: "agent_1",
          name: "Researcher",
          vault: { id: "vault_1", name: "Work" },
          gateway: { scheme: "https", address: "gateway.example.test:443" },
          expiresAt: null,
          provider: null,
          runtime: "linux",
        }),
    });
    const session = await provider().session(CREDENTIAL, context);
    expect(session.env).toMatchObject({
      HTTPS_PROXY: `https://x:${CREDENTIAL}@gateway.example.test:443`,
      ONECLI_AGENT_CREDENTIAL: CREDENTIAL,
      ONECLI_API_HOST: API,
    });
    expect(session.env.NO_PROXY?.split(",")).toContain("onecli.example.test");
    expect(session.setupCommand).toMatch(/^test -s "\$SSL_CERT_FILE" \|\| \{ .+; \}$/);
    expect(requests).toHaveLength(1);
    expect(new Headers(requests[0]?.init?.headers).get("authorization")).toBe(
      `Bearer ${CREDENTIAL}`,
    );
  });

  it("refuses a managing key without sending it, and an agent OneCLI disconnected", async () => {
    const requests = serve({ "GET /v2/agents/me": () => apiError(401, "unauthorized") });
    await expect(provider().session("oc_key_fakemanagingkey", context)).rejects.toBeInstanceOf(
      CredentialProxyRefused,
    );
    expect(requests).toEqual([]);
    await expect(provider().session(CREDENTIAL, context)).rejects.toBeInstanceOf(
      CredentialProxyRefused,
    );
  });
});

describe("OneCLI sign-ups", () => {
  const started = () =>
    Response.json(
      {
        id: "signup_1",
        pollToken: "fake-poll-token",
        userCode: "ABCD-EFGH",
        verificationUrl: "https://app.example.test/connect-agent",
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        interval: 1,
      },
      { status: 201 },
    );
  const approved = () =>
    Response.json({
      id: "agent_1",
      name: "Researcher",
      vaultId: "vault_1",
      runtime: "linux",
      provider: null,
      expiresAt: null,
      gateway: { scheme: "https", address: "gateway.example.test:443" },
      credential: CREDENTIAL,
    });

  it("names the agent after the bot and answers its credential once approved", async () => {
    vi.useFakeTimers();
    const requests = serve({
      "POST /v2/agent-signups": started,
      "POST /v2/agent-signups/signup_1/token": approved,
    });
    const signUp = await provider().signUp({ name: `  ${"Bot\tname ".repeat(10)}` }, context);
    expect(signUp).toMatchObject({ userCode: "ABCD-EFGH" });
    const credential = signUp.wait(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await credential).toBe(CREDENTIAL);
    const body = JSON.parse(String(requests[0]?.init?.body));
    expect(body).toEqual({ name: expect.stringMatching(/^Bot name Bot/), kind: "rakazo" });
    expect([...body.name]).toHaveLength(64);
  });

  it("ends when the person refuses, and leaves a cancelled wait as cancelled", async () => {
    vi.useFakeTimers();
    serve({
      "POST /v2/agent-signups": started,
      "POST /v2/agent-signups/signup_1/token": () => apiError(400, "access_denied"),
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
      "POST /v2/agent-signups": started,
      "POST /v2/agent-signups/signup_1/token": () => {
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
    const credential = signUp.wait(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await credential).toBe(CREDENTIAL);

    const pending = await provider().signUp({ name: "Researcher" }, context);
    const over = expect(pending.wait(new AbortController().signal)).rejects.toSatisfy(
      ended("expired"),
    );
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    await over;
  });
});
