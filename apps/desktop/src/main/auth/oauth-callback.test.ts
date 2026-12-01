import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  attachPopupOAuthCapture,
  capturePopupOAuthCallback,
  createMcpOAuthExpectationStore,
  mcpLoopbackRefusalFrom,
  mcpOAuthCallbackFrom,
  oauthCallbackFrom,
  parseMcpOAuthExpectation,
} from "./oauth-callback.js";

describe("loopback OAuth callbacks", () => {
  it("reads the code and state Anthropic redirects with", () => {
    expect(
      oauthCallbackFrom("http://localhost:53692/callback?code=ac_123&state=verifier_456"),
    ).toEqual({ code: "ac_123", state: "verifier_456" });
  });

  it("accepts the loopback addresses a provider may redirect to", () => {
    expect(oauthCallbackFrom("http://127.0.0.1:53692/callback?code=ac_123")).toEqual({
      code: "ac_123",
    });
    expect(oauthCallbackFrom("http://[::1]:53692/callback?code=ac_123")).toEqual({
      code: "ac_123",
    });
  });

  it("omits state when the provider redirects without one", () => {
    expect(oauthCallbackFrom("http://localhost:53692/callback?code=ac_123")).toEqual({
      code: "ac_123",
    });
  });

  it("ignores the authorize page and other steps of the flow", () => {
    expect(oauthCallbackFrom("https://claude.ai/oauth/authorize?code=true")).toBeUndefined();
    expect(oauthCallbackFrom("http://localhost:53692/callback")).toBeUndefined();
    expect(oauthCallbackFrom("http://localhost:5173/")).toBeUndefined();
  });

  it("does not treat a remote host as a loopback callback", () => {
    expect(oauthCallbackFrom("https://example.com/callback?code=ac_123")).toBeUndefined();
    expect(oauthCallbackFrom("https://localhost.example.com/callback?code=ac_123")).toBeUndefined();
  });

  it("ignores non-http schemes and unparseable targets", () => {
    expect(oauthCallbackFrom("file:///callback?code=ac_123")).toBeUndefined();
    expect(oauthCallbackFrom("rakazo://localhost/callback?code=ac_123")).toBeUndefined();
    expect(oauthCallbackFrom("not a url")).toBeUndefined();
  });

  it("ignores whitespace-only codes", () => {
    expect(oauthCallbackFrom("http://localhost:53692/callback?code=%20%20")).toBeUndefined();
  });

  it("does not capture the app renderer origin used by MCP and other in-app callbacks", () => {
    expect(
      oauthCallbackFrom("http://127.0.0.1:5173/mcp/oauth/callback?code=mcp_123&state=s", {
        excludeOrigins: ["http://127.0.0.1:5173"],
      }),
    ).toBeUndefined();
    expect(
      oauthCallbackFrom("http://localhost:53692/callback?code=ac_123", {
        excludeOrigins: ["http://127.0.0.1:5173"],
      }),
    ).toEqual({ code: "ac_123" });
  });
});

it("lets SSO reach its API callback instead of capturing a separate loopback origin", () => {
  const url = "http://127.0.0.1:3100/api/auth/callback/oidc?code=sso-code&state=sso-state";
  expect(
    oauthCallbackFrom(url, {
      frameName: "rakazo-sso-oauth",
      excludeOrigins: ["http://127.0.0.1:5173"],
    }),
  ).toBeUndefined();
  expect(
    oauthCallbackFrom("http://localhost:53692/callback?code=model-code", {
      frameName: "rakazo-model-oauth",
    }),
  ).toEqual({ code: "model-code" });
});

describe("MCP sign-in callbacks", () => {
  const appOrigin = "https://rakazo.example.com";

  it("reads the code from the app's own callback route", () => {
    expect(
      mcpOAuthCallbackFrom(
        `${appOrigin}/mcp/oauth/callback?code=mcp_123&state=session-456`,
        appOrigin,
      ),
    ).toEqual({ code: "mcp_123", state: "session-456" });
  });

  it("ignores another origin, another route and the authorize step", () => {
    expect(
      mcpOAuthCallbackFrom(
        "https://elsewhere.example.com/mcp/oauth/callback?code=mcp_123&state=s",
        appOrigin,
      ),
    ).toBeUndefined();
    expect(
      mcpOAuthCallbackFrom(`${appOrigin}/app?code=mcp_123&state=s`, appOrigin),
    ).toBeUndefined();
    expect(mcpOAuthCallbackFrom(`${appOrigin}/mcp/oauth/callback`, appOrigin)).toBeUndefined();
    expect(mcpOAuthCallbackFrom("not a url", appOrigin)).toBeUndefined();
  });

  it("needs exactly one code and one state", () => {
    expect(
      mcpOAuthCallbackFrom(`${appOrigin}/mcp/oauth/callback?code=a&code=b&state=s`, appOrigin),
    ).toBeUndefined();
    expect(
      mcpOAuthCallbackFrom(`${appOrigin}/mcp/oauth/callback?code=a&state=s&state=t`, appOrigin),
    ).toBeUndefined();
    expect(
      mcpOAuthCallbackFrom(`${appOrigin}/mcp/oauth/callback?code=a&state=%20`, appOrigin),
    ).toBeUndefined();
  });

  it("reports a refusal for its attempt instead of leaving its window open", () => {
    expect(
      mcpOAuthCallbackFrom(
        `${appOrigin}/mcp/oauth/callback?error=access_denied&state=s`,
        appOrigin,
      ),
    ).toEqual({ code: null, state: "s" });
    expect(
      mcpOAuthCallbackFrom(`${appOrigin}/mcp/oauth/callback?error=access_denied`, appOrigin),
    ).toBeUndefined();
    expect(
      mcpOAuthCallbackFrom(`${appOrigin}/mcp/oauth/callback?code=c&error=&state=s`, appOrigin),
    ).toBeUndefined();
    expect(
      mcpOAuthCallbackFrom(`${appOrigin}/mcp/oauth/callback?code=c&error=%20&state=s`, appOrigin),
    ).toBeUndefined();
    expect(
      mcpOAuthCallbackFrom(
        `${appOrigin}/mcp/oauth/callback?code=%20&error=access_denied&state=s`,
        appOrigin,
      ),
    ).toBeUndefined();
  });
});

describe("an MCP sign-in refused on a loopback redirect", () => {
  it("reports the refusal for its attempt", () => {
    expect(
      mcpLoopbackRefusalFrom("http://127.0.0.1:53682/callback?error=access_denied&state=s"),
    ).toEqual({ code: null, state: "s" });
    expect(
      mcpLoopbackRefusalFrom("http://localhost:1/callback?error=server_error&state=s"),
    ).toEqual({ code: null, state: "s" });
  });

  it("leaves a code, another host, and an attempt it cannot name to the other readers", () => {
    for (const url of [
      "http://127.0.0.1:53682/callback?code=c&state=s",
      "http://127.0.0.1:53682/callback?code=c&error=access_denied&state=s",
      "http://127.0.0.1:53682/callback?error=access_denied",
      "http://127.0.0.1:53682/callback?error=access_denied&state=s&state=t",
      "http://127.0.0.1:53682/callback?error=&state=s",
      "http://127.0.0.1:53682/callback?error=access_denied&state=s&iss=https://a.test&iss=https://b.test",
      "https://127.0.0.1:53682/callback?error=access_denied&state=s",
      "https://provider.example.com/callback?error=access_denied&state=s",
      "not a url",
    ])
      expect(mcpLoopbackRefusalFrom(url)).toBeUndefined();
  });
});

describe("RFC 9207 iss handling and popup expectation validation", () => {
  const appOrigin = "https://rakazo.example.com";
  const issuer = "https://auth.example.test";
  const encodedIssuer = encodeURIComponent(issuer);
  const expectation = {
    serverId: "clx123",
    state: "session-1",
    expectedIssuer: issuer,
    issRequired: true,
  };

  it("extracts decoded iss verbatim and rejects duplicate iss across callback readers", () => {
    expect(
      mcpOAuthCallbackFrom(
        `${appOrigin}/mcp/oauth/callback?code=c&state=s&iss=${encodedIssuer}`,
        appOrigin,
      ),
    ).toEqual({ code: "c", state: "s", iss: issuer });
    expect(
      mcpOAuthCallbackFrom(
        `${appOrigin}/mcp/oauth/callback?code=c&state=s&iss=${encodedIssuer}&iss=https://evil.test`,
        appOrigin,
      ),
    ).toBeUndefined();
    expect(
      oauthCallbackFrom(`http://127.0.0.1:53682/callback?code=c&state=s&iss=${encodedIssuer}`),
    ).toEqual({ code: "c", state: "s", iss: issuer });
    expect(
      oauthCallbackFrom(
        `http://127.0.0.1:53682/callback?code=c&state=s&iss=${encodedIssuer}&iss=https://evil.test`,
      ),
    ).toBeUndefined();
    expect(
      mcpLoopbackRefusalFrom(
        `http://127.0.0.1:53682/callback?error=access_denied&state=s&iss=${encodedIssuer}`,
      ),
    ).toEqual({ code: null, state: "s", iss: issuer });
  });

  it("ignores unverified or mismatched redirects without tearing down the active popup", () => {
    for (const url of [
      // App callback error responses with mismatched, missing, duplicate iss, or wrong state.
      `${appOrigin}/mcp/oauth/callback?error=access_denied&error_description=Spoofed&state=session-1&iss=https://evil.test`,
      `${appOrigin}/mcp/oauth/callback?error=access_denied&state=session-1&iss=${encodeURIComponent(`${issuer}/`)}`,
      `${appOrigin}/mcp/oauth/callback?error=access_denied&state=session-1`,
      `${appOrigin}/mcp/oauth/callback?error=access_denied&state=session-1&iss=${encodedIssuer}&iss=https://evil.test`,
      `${appOrigin}/mcp/oauth/callback?error=access_denied&state=wrong-state&iss=${encodedIssuer}`,
      `${appOrigin}/mcp/oauth/callback?error=access_denied&state=%20session-1%20&iss=${encodedIssuer}`,
      `${appOrigin}/mcp/oauth/callback?error=access_denied&error=server_error&state=session-1&iss=${encodedIssuer}`,
      `${appOrigin}/mcp/oauth/callback?error=access_denied&error_description=a&error_description=b&state=session-1&iss=${encodedIssuer}`,
      // App callback code responses with mismatched, missing, padded state, or duplicate params.
      `${appOrigin}/mcp/oauth/callback?code=c&state=session-1&iss=https://evil.test`,
      `${appOrigin}/mcp/oauth/callback?code=c&state=session-1`,
      `${appOrigin}/mcp/oauth/callback?code=c&state=%20session-1%20&iss=${encodedIssuer}`,
      `${appOrigin}/mcp/oauth/callback?code=c&state=session-1&state=other&iss=${encodedIssuer}`,
      `${appOrigin}/mcp/oauth/callback?code=c1&code=c2&state=session-1&iss=${encodedIssuer}`,
      `${appOrigin}/mcp/oauth/callback?code=c&error=access_denied&state=session-1&iss=${encodedIssuer}`,
      `${appOrigin}/mcp/oauth/callback?code=c&error=&state=session-1&iss=${encodedIssuer}`,
      `${appOrigin}/mcp/oauth/callback?code=c&error=%20&state=session-1&iss=${encodedIssuer}`,
      `${appOrigin}/mcp/oauth/callback?code=%20&error=access_denied&state=session-1&iss=${encodedIssuer}`,
      `${appOrigin}/mcp/oauth/callback?code=c&error_description=desc&state=session-1&iss=${encodedIssuer}`,
      // Loopback refusals and codes with mismatched, missing, padded state, or duplicate params.
      `http://127.0.0.1:53682/callback?error=access_denied&state=session-1&iss=https://evil.test`,
      `http://127.0.0.1:53682/callback?error=access_denied&state=session-1`,
      `http://127.0.0.1:53682/callback?error=access_denied&state=%20session-1%20&iss=${encodedIssuer}`,
      `http://127.0.0.1:53682/callback?error=access_denied&error=server_error&state=session-1&iss=${encodedIssuer}`,
      `http://127.0.0.1:53682/callback?error=access_denied&error_description=a&error_description=b&state=session-1&iss=${encodedIssuer}`,
      `http://127.0.0.1:53682/callback?code=c&state=session-1&iss=https://evil.test`,
      `http://127.0.0.1:53682/callback?code=c&state=session-1`,
      `http://127.0.0.1:53682/callback?code=c&state=%20session-1%20&iss=${encodedIssuer}`,
      `http://127.0.0.1:53682/callback?code=c&state=session-1&state=other&iss=${encodedIssuer}`,
      `http://127.0.0.1:53682/callback?code=c1&code=c2&state=session-1&iss=${encodedIssuer}`,
      `http://127.0.0.1:53682/callback?code=c&error=access_denied&state=session-1&iss=${encodedIssuer}`,
      `http://127.0.0.1:53682/callback?code=c&error=&state=session-1&iss=${encodedIssuer}`,
      `http://127.0.0.1:53682/callback?code=c&error=%20&state=session-1&iss=${encodedIssuer}`,
      `http://127.0.0.1:53682/callback?code=%20&error=access_denied&state=session-1&iss=${encodedIssuer}`,
      `http://127.0.0.1:53682/callback?code=c&error_description=desc&state=session-1&iss=${encodedIssuer}`,
      `http://127.0.0.1:53682/callback?code=c&state=session-1&iss=${encodedIssuer}&iss=https://evil.test`,
    ]) {
      expect(
        capturePopupOAuthCallback({
          url,
          appOrigin,
          frameName: "rakazo-mcp-signin:clx123",
          mcpServerId: "clx123",
          expectation,
        }),
        url,
      ).toMatchObject({ action: "ignore" });
    }
    // A local loopback authorize request carrying only `state` is still allowed to load.
    expect(
      capturePopupOAuthCallback({
        url: "http://127.0.0.1:8080/authorize?response_type=code&state=session-1",
        appOrigin,
        frameName: "rakazo-mcp-signin:clx123",
        mcpServerId: "clx123",
        expectation,
      }),
    ).toEqual({ action: "allow" });
  });

  it("captures verified MCP popup callbacks and refusals with matching state and iss", () => {
    expect(
      capturePopupOAuthCallback({
        url: `${appOrigin}/mcp/oauth/callback?code=mcp_123&state=session-1&iss=${encodedIssuer}`,
        appOrigin,
        frameName: "rakazo-mcp-signin:clx123",
        mcpServerId: "clx123",
        expectation,
      }),
    ).toEqual({
      action: "capture",
      preventDefault: true,
      channel: "desktop.mcpBrowser.callback",
      payload: { serverId: "clx123", code: "mcp_123", state: "session-1", iss: issuer },
    });

    expect(
      capturePopupOAuthCallback({
        url: `${appOrigin}/mcp/oauth/callback?error=access_denied&state=session-1&iss=${encodedIssuer}`,
        appOrigin,
        frameName: "rakazo-mcp-signin:clx123",
        mcpServerId: "clx123",
        expectation,
      }),
    ).toEqual({
      action: "capture",
      preventDefault: true,
      channel: "desktop.mcpBrowser.callback",
      payload: { serverId: "clx123", code: null, state: "session-1", iss: issuer },
    });

    expect(
      capturePopupOAuthCallback({
        url: `http://127.0.0.1:53682/callback?code=lb_123&state=session-1&iss=${encodedIssuer}`,
        appOrigin,
        frameName: "rakazo-mcp-signin:clx123",
        mcpServerId: "clx123",
        expectation,
      }),
    ).toEqual({
      action: "capture",
      preventDefault: true,
      channel: "desktop.oauth.callback",
      payload: { code: "lb_123", state: "session-1", iss: issuer },
    });
  });

  it("validates untrusted expectation payloads and expires stored expectations", () => {
    expect(parseMcpOAuthExpectation(expectation)).toEqual(expectation);
    expect(
      parseMcpOAuthExpectation({ serverId: "clx123", state: "session-1", issRequired: false }),
    ).toEqual({ serverId: "clx123", state: "session-1", issRequired: false });
    expect(
      parseMcpOAuthExpectation({ serverId: "clx123", state: "session-1", issRequired: true }),
    ).toBeUndefined();
    expect(parseMcpOAuthExpectation({ ...expectation, serverId: "../bad" })).toBeUndefined();
    expect(parseMcpOAuthExpectation({ ...expectation, expectedIssuer: "" })).toBeUndefined();
    expect(parseMcpOAuthExpectation({ ...expectation, issRequired: "true" })).toBeUndefined();

    // A state-only expectation (from an earlier API omitting issuer fields) still rejects
    // wrong-state redirects while capturing matching callbacks with or without `iss`.
    const stateOnly = { serverId: "clx123", state: "session-1", issRequired: false };
    expect(
      capturePopupOAuthCallback({
        url: "https://app.rakazo.ai/mcp/oauth/callback?code=c1&state=wrong-state",
        appOrigin: "https://app.rakazo.ai",
        frameName: "rakazo-mcp-signin:clx123",
        mcpServerId: "clx123",
        expectation: stateOnly,
      }),
    ).toEqual({ action: "ignore", preventDefault: true });
    expect(
      capturePopupOAuthCallback({
        url: `https://app.rakazo.ai/mcp/oauth/callback?code=c1&state=session-1&iss=${encodedIssuer}`,
        appOrigin: "https://app.rakazo.ai",
        frameName: "rakazo-mcp-signin:clx123",
        mcpServerId: "clx123",
        expectation: stateOnly,
      }),
    ).toEqual({
      action: "capture",
      preventDefault: true,
      channel: "desktop.mcpBrowser.callback",
      payload: { serverId: "clx123", code: "c1", state: "session-1", iss: issuer },
    });
    expect(
      capturePopupOAuthCallback({
        url: "http://127.0.0.1:53682/callback?code=lb1&state=session-1",
        appOrigin: "https://app.rakazo.ai",
        frameName: "rakazo-mcp-signin:clx123",
        mcpServerId: "clx123",
        expectation: stateOnly,
      }),
    ).toEqual({
      action: "capture",
      preventDefault: true,
      channel: "desktop.oauth.callback",
      payload: { code: "lb1", state: "session-1" },
    });

    let now = 1_000;
    const store = createMcpOAuthExpectationStore(() => now);
    const owner = {};
    store.set(owner, expectation);
    expect(store.get(owner, "clx123")).toEqual(expectation);
    store.clear(owner, "clx123", "other-state");
    expect(store.get(owner, "clx123")).toEqual(expectation);
    now += 10 * 60_000 + 1;
    expect(store.get(owner, "clx123")).toBeUndefined();

    store.set(owner, expectation);
    store.clearAll(owner);
    expect(store.get(owner, "clx123")).toBeUndefined();
  });

  it("clears the matching expectation when its popup closes without wiping a newer attempt", () => {
    const store = createMcpOAuthExpectationStore();
    const owner = {
      isDestroyed: () => false,
      webContents: { send: vi.fn() },
    };
    const makePopup = () => {
      const popupEvents = new EventEmitter();
      const contentsEvents = new EventEmitter();
      let destroyed = false;
      const popup = {
        isDestroyed: () => destroyed,
        close: vi.fn(() => {
          destroyed = true;
          popupEvents.emit("closed");
        }),
        once: (event: "closed", listener: () => void) => {
          popupEvents.once(event, listener);
        },
        emitClosed: () => popupEvents.emit("closed"),
        webContents: {
          on: (event: string, listener: (...args: unknown[]) => void) => {
            contentsEvents.on(event, listener);
          },
          emit: (event: string, ...args: unknown[]) => contentsEvents.emit(event, ...args),
        },
      };
      return popup;
    };

    // Closing the popup before the provider returns removes its expectation immediately.
    store.set(owner.webContents, expectation);
    const popup1 = makePopup();
    attachPopupOAuthCapture({
      owner,
      popup: popup1 as never,
      appOrigin,
      frameName: "rakazo-mcp-signin:clx123",
      expectations: store,
    });
    popup1.emitClosed();
    expect(store.get(owner.webContents, "clx123")).toBeUndefined();

    // Closing an older popup after a replacement expectation is registered leaves the newer one intact,
    // even if the older popup navigates before closing (with or without a second popup open).
    store.set(owner.webContents, expectation);
    const popup2 = makePopup();
    attachPopupOAuthCapture({
      owner,
      popup: popup2 as never,
      appOrigin,
      frameName: "rakazo-mcp-signin:clx123",
      expectations: store,
    });
    const newer = { ...expectation, state: "session-2" };
    store.set(owner.webContents, newer);
    // Unrelated navigation on popup2 before popup2New opens must not steal session-2.
    popup2.webContents.emit("did-start-navigation", {
      isMainFrame: true,
      url: "https://auth.example.test/login?step=2",
    });
    const popup2New = makePopup();
    attachPopupOAuthCapture({
      owner,
      popup: popup2New as never,
      appOrigin,
      frameName: "rakazo-mcp-signin:clx123",
      expectations: store,
    });
    // Even if the older popup navigates to a URL containing session-2 and closes, popup2New owns session-2.
    popup2.webContents.emit("did-start-navigation", {
      isMainFrame: true,
      url: "https://auth.example.test/authorize?state=session-2",
    });
    popup2.emitClosed();
    expect(store.get(owner.webContents, "clx123")).toEqual(newer);
    popup2New.emitClosed();
    expect(store.get(owner.webContents, "clx123")).toBeUndefined();

    // Reusing an open active popup for a retry binds its close cleanup only when it navigates with the new state.
    store.set(owner.webContents, newer);
    const popup3 = makePopup();
    attachPopupOAuthCapture({
      owner,
      popup: popup3 as never,
      appOrigin,
      frameName: "rakazo-mcp-signin:clx123",
      expectations: store,
    });
    const retried = { ...expectation, state: "session-3" };
    store.set(owner.webContents, retried);
    popup3.webContents.emit("did-start-navigation", {
      isMainFrame: true,
      url: "https://auth.example.test/authorize?state=session-3",
    });
    popup3.emitClosed();
    expect(store.get(owner.webContents, "clx123")).toBeUndefined();

    // Closing a popup after its owner BrowserWindow is destroyed must not access `owner.webContents`.
    const destroyedContents = { send: vi.fn() };
    let ownerDestroyed = false;
    const destroyingOwner = {
      isDestroyed: () => ownerDestroyed,
      get webContents() {
        if (ownerDestroyed) throw new TypeError("Object has been destroyed");
        return destroyedContents;
      },
    };
    store.set(destroyedContents, expectation);
    const popup4 = makePopup();
    attachPopupOAuthCapture({
      owner: destroyingOwner,
      popup: popup4 as never,
      appOrigin,
      frameName: "rakazo-mcp-signin:clx123",
      expectations: store,
    });
    ownerDestroyed = true;
    expect(() => popup4.emitClosed()).not.toThrow();
    expect(store.get(destroyedContents, "clx123")).toBeUndefined();
  });
});
