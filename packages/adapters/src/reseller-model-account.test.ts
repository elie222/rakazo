import { getLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExternalModelAccountError } from "./model-account-provider.js";
import { ResellerModelAccountProvider } from "./reseller-model-account.js";

afterEach(() => vi.unstubAllEnvs());

const identity = { issuer: "https://identity.example.test", subject: "subject-1" };
const config = {
  origin: "https://accounts.example.test",
  credential: "fake-application-credential",
  authorizationOrigins: ["https://gateway.example.test"],
};
function fixture(body: unknown, status = 200) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body, { status }));
  return { fetch, provider: new ResellerModelAccountProvider(config, fetch) };
}

describe("external model account protocol", () => {
  it("logs transport and HTTP failures without upstream bodies, identities or credentials", async () => {
    const warning = vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined);
    try {
      await expect(
        fixture({ error: "private upstream detail", retryable: false }, 401).provider.ensure(
          identity,
        ),
      ).rejects.toMatchObject({ reason: "rejected" });
      expect(warning).toHaveBeenLastCalledWith("Model account service rejected a request", {
        operation: "keys/ensure",
        httpStatus: 401,
        rejectionCode: "unknown",
      });
      const transport = vi.fn<typeof fetch>(async () => {
        throw new Error("private transport detail");
      });
      await expect(
        new ResellerModelAccountProvider(config, transport).balance(identity),
      ).rejects.toMatchObject({ reason: "unavailable" });
      expect(warning).toHaveBeenLastCalledWith("Model account service request failed", {
        operation: "balance/query",
        failure: "transport",
        httpStatus: undefined,
      });
      transport.mockResolvedValueOnce(new Response("private invalid JSON", { status: 502 }));
      await expect(
        new ResellerModelAccountProvider(config, transport).ensure(identity),
      ).rejects.toMatchObject({ reason: "unavailable" });
      expect(warning).toHaveBeenLastCalledWith("Model account service request failed", {
        operation: "keys/ensure",
        failure: "response",
        httpStatus: 502,
      });
      await expect(
        fixture({ private: "invalid success response" }).provider.ensure(identity),
      ).rejects.toMatchObject({ reason: "unavailable" });
      expect(warning).toHaveBeenLastCalledWith("Model account service request failed", {
        operation: "keys/ensure",
        failure: "response",
        httpStatus: 200,
      });
      const logged = JSON.stringify(warning.mock.calls);
      for (const secret of ["private", config.credential, identity.subject, identity.issuer])
        expect(logged).not.toContain(secret);
    } finally {
      warning.mockRestore();
    }
  });

  it.each([
    "TOKENONE_GROUP_FORBIDDEN",
    "TOKENONE_USER_DISABLED",
    "APP_USER_AUTHORIZATION_REQUIRED",
    "SCOPE_FORBIDDEN",
    "AUTHORIZATION_FLOW_INVALID",
  ])("records the safe authorization failure code %s without response details", async (code) => {
    const warning = vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined);
    try {
      const { provider, fetch } = fixture(
        { error: code, retryable: false, detail: "private response detail" },
        403,
      );
      await expect(
        provider.complete({ code: "private-authorization-code", codeVerifier: "v".repeat(43) }),
      ).rejects.toMatchObject({ reason: "rejected" });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledExactlyOnceWith("Model account service rejected a request", {
        operation: "authorizations/complete",
        httpStatus: 403,
        rejectionCode: code,
      });
      expect(JSON.stringify(warning.mock.calls)).not.toContain("private");
    } finally {
      warning.mockRestore();
    }
  });

  it("uses a private HTTP API while keeping browser authorization on HTTPS", async () => {
    const transport = vi.fn<typeof fetch>(async () =>
      Response.json({ status: "ready", api_key: { key: "fake-user-key" } }),
    );
    const privateConfig = { ...config, origin: "http://accounts.internal:55100" };
    const provider = new ResellerModelAccountProvider(privateConfig, transport);
    await expect(provider.ensure(identity)).resolves.toEqual({ apiKey: "fake-user-key" });
    expect(transport.mock.calls[0]).toMatchObject([
      "http://accounts.internal:55100/api/apps/keys/ensure",
      { redirect: "error", headers: { authorization: "Bearer fake-application-credential" } },
    ]);
    const input = {
      identity,
      redirectUri: "https://app.example.test/callback",
      state: "s".repeat(43),
      codeChallenge: "c".repeat(43),
    };
    transport.mockResolvedValueOnce(
      Response.json({ authorization_url: "https://gateway.example.test/start", expires_in: 300 }),
    );
    await expect(provider.authorize(input)).resolves.toMatchObject({
      url: "https://gateway.example.test/start",
    });
    transport.mockResolvedValueOnce(
      Response.json({ authorization_url: "http://gateway.example.test/start", expires_in: 300 }),
    );
    await expect(provider.authorize(input)).rejects.toMatchObject({ reason: "unavailable" });
    transport.mockClear();
    await expect(
      provider.authorize({ ...input, redirectUri: "http://app.example.test/callback" }),
    ).rejects.toThrow("Invalid authorization callback");
    expect(transport).not.toHaveBeenCalled();
    expect(
      () =>
        new ResellerModelAccountProvider({
          ...privateConfig,
          authorizationOrigins: ["http://gateway.example.test"],
        }),
    ).toThrow();
  });

  it("accepts a plain HTTP authorization origin for a listed development host", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("RAKAZO_DEV_PLAIN_HTTP_HOSTS", ".tunnel.example.test");
    const transport = vi.fn<typeof fetch>(async () =>
      Response.json({
        authorization_url: "http://gateway.tunnel.example.test/start",
        expires_in: 300,
      }),
    );
    const provider = new ResellerModelAccountProvider(
      { ...config, authorizationOrigins: ["http://gateway.tunnel.example.test"] },
      transport,
    );
    await expect(
      provider.authorize({
        identity,
        redirectUri: "https://app.example.test/auth/model/callback",
        state: "s".repeat(43),
        codeChallenge: "c".repeat(43),
      }),
    ).resolves.toEqual({
      url: "http://gateway.tunnel.example.test/start",
      expiresIn: 300,
    });
  });

  it.each([
    ["without the list", ""],
    ["for a host the listed suffix does not end", ".tunnel.example.test"],
  ])("keeps refusing a plain HTTP authorization origin %s", (_case, hosts) => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("RAKAZO_DEV_PLAIN_HTTP_HOSTS", hosts);
    expect(
      () =>
        new ResellerModelAccountProvider(
          {
            ...config,
            authorizationOrigins: [
              hosts ? "http://gateway-evil.example.test" : "http://gateway.tunnel.example.test",
            ],
          },
          vi.fn<typeof fetch>(),
        ),
    ).toThrow("Invalid model account origin");
  });

  it("only obtains the user key and sends the exact identity contract", async () => {
    const { fetch, provider } = fixture({
      status: "ready",
      api_key: { key: "fake-user-key", id: "42" },
    });
    expect(await provider.ensure(identity)).toEqual({ apiKey: "fake-user-key" });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://accounts.example.test/api/apps/keys/ensure");
    expect(JSON.parse(init!.body as string)).toEqual({ identity });
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: { authorization: "Bearer fake-application-credential" },
    });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
  });

  it("keeps large, negative and zero balances as exact decimal strings", async () => {
    for (const amount of ["999999999999999999.99", "-12.34", "0.00"]) {
      const { provider } = fixture({ data: { balance: { amount, unit: "QUOTA" } } });
      expect(await provider.balance(identity)).toEqual({ amount, unit: "QUOTA" });
    }
  });

  it("validates successful responses instead of inventing a key or zero balance", async () => {
    for (const body of [
      {},
      { data: { balance: { amount: 0, unit: "USD" } } },
      { data: { balance: { amount: "0.00", unit: "UNKNOWN" } } },
    ]) {
      await expect(fixture(body).provider.balance(identity)).rejects.toMatchObject({
        reason: "unavailable",
      });
    }
    await expect(
      fixture({ status: "ready", api_key: { key: "key\r\ninjected" } }).provider.ensure(identity),
    ).rejects.toMatchObject({ reason: "unavailable" });
  });

  it("only requests authorization for the exact ensure denial", async () => {
    const { provider } = fixture(
      { error: "APP_USER_AUTHORIZATION_REQUIRED", retryable: false },
      403,
    );
    await expect(provider.ensure(identity)).rejects.toMatchObject({
      reason: "authorization_required",
    });
    await expect(provider.balance(identity)).rejects.toMatchObject({ reason: "rejected" });
    await expect(
      fixture({ error: "OTHER_ERROR", retryable: false }, 403).provider.ensure(identity),
    ).rejects.toMatchObject({ reason: "rejected" });
  });

  it("reports a depleted key as quota exhaustion on ensure", async () => {
    const { provider } = fixture({ error: "TOKENONE_KEY_QUOTA_EXHAUSTED", retryable: false }, 409);
    await expect(provider.ensure(identity)).rejects.toMatchObject({
      reason: "quota_exhausted",
      retryable: false,
    });
  });

  it("does not automatically retry writes or expose upstream error details", async () => {
    const { fetch, provider } = fixture(
      { error: "APP_DATABASE_UNAVAILABLE", retryable: true, detail: "private upstream detail" },
      503,
    );
    const error = await provider
      .complete({ code: "fake-code", codeVerifier: "v".repeat(43) })
      .catch((error) => error);
    expect(error).toBeInstanceOf(ExternalModelAccountError);
    expect(error).toMatchObject({ reason: "unavailable", retryable: true });
    expect(String(error)).not.toContain("private");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(
      fixture({ error: "OTHER_ERROR", retryable: true }, 503).provider.ensure(identity),
    ).rejects.toMatchObject({ retryable: false });
  });

  it("does not interpret an application credential failure as expired local login", async () => {
    await expect(
      fixture({ error: "INVALID_CREDENTIAL", retryable: false }, 401).provider.balance(identity),
    ).rejects.toMatchObject({ reason: "rejected", retryable: false });
  });

  it("starts authorization with PKCE and validates the returned browser destination", async () => {
    const input = {
      identity,
      redirectUri: "https://app.example.test/auth/model/callback",
      state: "s".repeat(43),
      codeChallenge: "c".repeat(43),
    };
    const { fetch, provider } = fixture({
      authorization_url: "https://gateway.example.test/start?flow=fake",
      expires_in: 300,
    });
    expect(await provider.authorize(input)).toEqual({
      url: "https://gateway.example.test/start?flow=fake",
      expiresIn: 300,
    });
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toEqual({
      identity,
      redirect_uri: input.redirectUri,
      state: input.state,
      code_challenge: input.codeChallenge,
    });
    for (const url of [
      "https://evil.example.test/start",
      "http://gateway.example.test/start",
      "https://user:pass@gateway.example.test/start",
      "malformed",
    ]) {
      await expect(
        fixture({ authorization_url: url, expires_in: 300 }).provider.authorize(input),
      ).rejects.toMatchObject({ reason: "unavailable" });
    }
  });

  it("completes and revokes without returning provider payloads", async () => {
    const completed = fixture({ status: "authorized", app_id: "example" });
    await expect(
      completed.provider.complete({ code: "code", codeVerifier: "v".repeat(43) }),
    ).resolves.toBeUndefined();
    expect(JSON.parse(completed.fetch.mock.calls[0]![1]!.body as string)).toEqual({
      code: "code",
      code_verifier: "v".repeat(43),
    });
    await expect(fixture({ status: "revoked" }).provider.revoke(identity)).resolves.toBeUndefined();
    await expect(fixture({}).provider.revoke(identity)).rejects.toMatchObject({
      reason: "unavailable",
    });
  });

  it("rejects invalid local input before sending credentials", async () => {
    const { fetch, provider } = fixture({});
    await expect(provider.ensure({ ...identity, subject: " " })).rejects.toThrow();
    await expect(provider.ensure({ ...identity, subject: "x".repeat(501) })).rejects.toThrow();
    await expect(provider.complete({ code: "code", codeVerifier: "short" })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    expect(
      () =>
        new ResellerModelAccountProvider({
          ...config,
          origin: "https://accounts.example.test/other",
        }),
    ).toThrow();
  });

  it("contains network errors and propagates caller cancellation to the transport", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      expect(init!.signal!.aborted).toBe(true);
      throw new Error("network details including secrets");
    });
    await expect(
      new ResellerModelAccountProvider(config, fetch).ensure(identity, controller.signal),
    ).rejects.toThrow("Model account is unavailable. Try again later.");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

it("uses validated HTTPS authorization URLs without requiring a deployment allowlist", async () => {
  const transport = vi.fn<typeof fetch>(async () =>
    Response.json({
      authorization_url: "https://channel.example.test/authorize?state=opaque",
      expires_in: 300,
    }),
  );
  const provider = new ResellerModelAccountProvider(
    { origin: config.origin, credential: config.credential },
    transport,
  );
  const input = {
    identity,
    redirectUri: "https://app.example.test/callback",
    state: "s".repeat(43),
    codeChallenge: "c".repeat(43),
  };
  expect((await provider.authorize(input)).url).toContain("https://channel.example.test/");
  for (const url of [
    "http://channel.example.test/",
    "javascript:alert(1)",
    "https://user:password@channel.example.test/",
    "https://channel.example.test/#token",
  ]) {
    transport.mockResolvedValueOnce(Response.json({ authorization_url: url, expires_in: 300 }));
    await expect(provider.authorize(input)).rejects.toThrow();
  }
});
