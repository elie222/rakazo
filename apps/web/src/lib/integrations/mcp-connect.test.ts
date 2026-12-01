// @vitest-environment jsdom
import type { RakazoDesktopMcpOAuthCallback, RakazoDesktopOAuthCallback } from "@rakazo/contracts";
import { beforeEach, expect, it, vi } from "vitest";
import { connectMcpEndpoint, connectMcpOauth, MCP_OAUTH_CHANNEL } from "./mcp-connect";

const rpcMock = vi.hoisted(() => ({
  mcp: { servers: { connect: vi.fn() }, oauth: { begin: vi.fn(), complete: vi.fn() } },
}));
vi.mock("../query/rpc", () => ({
  rpc: rpcMock,
  createSpaceRpc: () => rpcMock,
  rpcForSpace: () => rpcMock,
  selectedSpaceId: () => null,
}));

const authorizationUrl = "https://provider.example.com/authorize?state=session-1";
const expectedIssuer = "https://provider.example.com";

function openPopup() {
  const value = { closed: false, close: vi.fn(() => (value.closed = true)) };
  vi.spyOn(window, "open").mockReturnValue(value as unknown as Window);
  return value;
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  rpcMock.mcp.oauth.begin.mockReset().mockResolvedValue({
    status: "authorization_required",
    sessionId: "session-1",
    authorizationUrl,
    expectedIssuer,
    issRequired: false,
  });
  rpcMock.mcp.oauth.complete.mockReset().mockResolvedValue({ ok: true });
  rpcMock.mcp.servers.connect.mockReset().mockResolvedValue({
    server: { id: "clx456" },
    signIn: {
      status: "authorization_required",
      sessionId: "session-1",
      authorizationUrl,
      expectedIssuer,
      issRequired: false,
    },
  });
});

it("gives the desktop shell a per-server sign-in window and completes its captured code once", async () => {
  let captured: ((callback: RakazoDesktopMcpOAuthCallback) => void) | undefined;
  const unsubscribe = vi.fn();
  window.rakazoDesktop = {
    platform: "darwin",
    mcpBrowser: {
      clear: vi.fn(),
      expectOAuth: vi.fn(async () => undefined),
      onOAuthCallback: (listener: (callback: RakazoDesktopMcpOAuthCallback) => void) => {
        captured = listener;
        return unsubscribe;
      },
    },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  openPopup();

  try {
    const connecting = connectMcpOauth("clx123");
    await vi.waitFor(() => expect(captured).toBeTypeOf("function"));
    expect(window.open).toHaveBeenCalledWith(
      authorizationUrl,
      "rakazo-mcp-signin:clx123",
      "popup,width=560,height=720",
    );

    // Another server's code, and a stale attempt's state, are not this sign-in.
    captured?.({ serverId: "other", code: "code-0", state: "session-1" });
    captured?.({ serverId: "clx123", code: "code-0", state: "session-0" });
    expect(rpcMock.mcp.oauth.complete).not.toHaveBeenCalled();

    // The shell can report one callback twice; the session completes only once.
    captured?.({ serverId: "clx123", code: "code-1", state: "session-1" });
    captured?.({ serverId: "clx123", code: "code-1", state: "session-1" });
    await expect(connecting).resolves.toBe("connected");
    expect(rpcMock.mcp.oauth.complete).toHaveBeenCalledOnce();
    expect(rpcMock.mcp.oauth.complete).toHaveBeenCalledWith({
      sessionId: "session-1",
      code: "code-1",
      state: "session-1",
    });
    expect(unsubscribe).toHaveBeenCalled();
  } finally {
    delete window.rakazoDesktop;
  }
});

it("keeps the browser flow's session-named window and callback page", async () => {
  openPopup();

  const connecting = connectMcpOauth("clx123");
  await vi.waitFor(() =>
    expect(window.open).toHaveBeenCalledWith(
      authorizationUrl,
      `${MCP_OAUTH_CHANNEL}:session-1`,
      "popup,width=560,height=720",
    ),
  );
  const callbackPage = new BroadcastChannel(MCP_OAUTH_CHANNEL);
  callbackPage.postMessage({ type: "mcp-oauth-complete", sessionId: "session-1" });
  callbackPage.close();

  await expect(connecting).resolves.toBe("connected");
  expect(rpcMock.mcp.oauth.complete).not.toHaveBeenCalled();
});

it("treats a refusal of this attempt as a cancel and ignores a stale one", async () => {
  let captured: ((callback: RakazoDesktopMcpOAuthCallback) => void) | undefined;
  window.rakazoDesktop = {
    platform: "linux",
    mcpBrowser: {
      clear: vi.fn(),
      expectOAuth: vi.fn(async () => undefined),
      onOAuthCallback: (listener: (callback: RakazoDesktopMcpOAuthCallback) => void) => {
        captured = listener;
        return () => undefined;
      },
    },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  openPopup();

  try {
    const connecting = connectMcpOauth("clx123");
    await vi.waitFor(() => expect(captured).toBeTypeOf("function"));
    captured?.({ serverId: "clx123", code: null, state: "session-0" });
    captured?.({ serverId: "clx123", code: null, state: "session-1" });

    await expect(connecting).resolves.toBe("cancelled");
    expect(rpcMock.mcp.oauth.complete).not.toHaveBeenCalled();
  } finally {
    delete window.rakazoDesktop;
  }
});

it("opens a catalog server's desktop sign-in window once the server exists", async () => {
  let captured: ((callback: RakazoDesktopMcpOAuthCallback) => void) | undefined;
  window.rakazoDesktop = {
    platform: "darwin",
    mcpBrowser: {
      clear: vi.fn(),
      expectOAuth: vi.fn(async () => undefined),
      onOAuthCallback: (listener: (callback: RakazoDesktopMcpOAuthCallback) => void) => {
        captured = listener;
        return () => undefined;
      },
    },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  openPopup();

  try {
    const connecting = connectMcpEndpoint({
      name: "Tracker",
      endpoint: "https://mcp.tracker.example/mcp",
      botId: "bot-1",
    });
    await vi.waitFor(() => expect(captured).toBeTypeOf("function"));
    expect(rpcMock.mcp.servers.connect).toHaveBeenCalledWith({
      name: "Tracker",
      endpoint: "https://mcp.tracker.example/mcp",
      botId: "bot-1",
      redirectUri: `${window.location.origin}/mcp/oauth/callback`,
      supportsIssuerCallback: true,
    });
    expect(window.open).toHaveBeenCalledWith(
      authorizationUrl,
      "rakazo-mcp-signin:clx456",
      "popup,width=560,height=720",
    );

    captured?.({ serverId: "clx456", code: "code-1", state: "session-1" });
    await expect(connecting).resolves.toBe("connected");
  } finally {
    delete window.rakazoDesktop;
  }
});

it("returns a catalog server that needs no sign-in without opening a window", async () => {
  rpcMock.mcp.servers.connect.mockResolvedValue({
    server: { id: "clx456" },
    signIn: { status: "authorization_not_requested" },
  });
  const open = vi.spyOn(window, "open");

  await expect(
    connectMcpEndpoint({ name: "Docs", endpoint: "https://docs.example/mcp" }),
  ).resolves.toBe("authorization_not_requested");
  expect(open).not.toHaveBeenCalled();
});

it("lets the desktop shell finish a sign-in the provider sent to a loopback address", async () => {
  let loopback: ((callback: RakazoDesktopOAuthCallback) => void) | undefined;
  const releaseLoopback = vi.fn();
  const releaseCallback = vi.fn();
  window.rakazoDesktop = {
    platform: "win32",
    mcpBrowser: {
      clear: vi.fn(),
      expectOAuth: vi.fn(async () => undefined),
      onOAuthCallback: () => releaseCallback,
    },
    oauth: {
      onCallback: (listener: (callback: RakazoDesktopOAuthCallback) => void) => {
        loopback = listener;
        return releaseLoopback;
      },
    },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  openPopup();

  try {
    const connecting = connectMcpOauth("clx123");
    await vi.waitFor(() => expect(loopback).toBeTypeOf("function"));
    expect(rpcMock.mcp.oauth.begin).toHaveBeenCalledWith({
      serverId: "clx123",
      redirectUri: `${window.location.origin}/mcp/oauth/callback`,
      capturesLoopback: true,
      supportsIssuerCallback: true,
    });

    // Another sign-in's loopback code, or one without a state, is not this session's.
    loopback?.({ code: "code-0", state: "session-0" });
    loopback?.({ code: "code-0" });
    expect(rpcMock.mcp.oauth.complete).not.toHaveBeenCalled();

    loopback?.({ code: "code-1", state: "session-1" });
    loopback?.({ code: "code-1", state: "session-1" });
    await expect(connecting).resolves.toBe("connected");
    expect(rpcMock.mcp.oauth.complete).toHaveBeenCalledOnce();
    expect(rpcMock.mcp.oauth.complete).toHaveBeenCalledWith({
      sessionId: "session-1",
      code: "code-1",
      state: "session-1",
    });
    expect(releaseLoopback).toHaveBeenCalled();
    expect(releaseCallback).toHaveBeenCalled();
  } finally {
    delete window.rakazoDesktop;
  }
});

it("does not offer a loopback redirect from a browser or an older desktop app", async () => {
  openPopup();
  void connectMcpOauth("clx123").catch(() => undefined);
  await vi.waitFor(() => expect(rpcMock.mcp.oauth.begin).toHaveBeenCalledOnce());
  expect(rpcMock.mcp.oauth.begin.mock.calls[0]?.[0].capturesLoopback).toBeUndefined();

  window.rakazoDesktop = {
    platform: "darwin",
    mcpBrowser: { clear: vi.fn(), onOAuthCallback: () => () => undefined },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  try {
    void connectMcpOauth("clx123").catch(() => undefined);
    await vi.waitFor(() => expect(rpcMock.mcp.oauth.begin).toHaveBeenCalledTimes(2));
    expect(rpcMock.mcp.oauth.begin.mock.calls[1]?.[0].capturesLoopback).toBeUndefined();
  } finally {
    delete window.rakazoDesktop;
  }
});

it("registers expectedIssuer with desktop main before opening popup and validates/forwards iss on both channels", async () => {
  const order: string[] = [];
  const expectOAuth = vi.fn(async () => {
    order.push("expectOAuth");
  });
  let popupCallback: ((callback: RakazoDesktopMcpOAuthCallback) => void) | undefined;
  let loopbackCallback: ((callback: RakazoDesktopOAuthCallback) => void) | undefined;
  rpcMock.mcp.oauth.begin.mockResolvedValue({
    status: "authorization_required",
    sessionId: "session-1",
    authorizationUrl,
    expectedIssuer,
    issRequired: true,
  });
  window.rakazoDesktop = {
    platform: "darwin",
    mcpBrowser: {
      clear: vi.fn(),
      expectOAuth,
      onOAuthCallback: (listener: (callback: RakazoDesktopMcpOAuthCallback) => void) => {
        popupCallback = listener;
        return () => undefined;
      },
    },
    oauth: {
      onCallback: (listener: (callback: RakazoDesktopOAuthCallback) => void) => {
        loopbackCallback = listener;
        return () => undefined;
      },
    },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  const popup = { closed: false, close: vi.fn(() => (popup.closed = true)) };
  vi.spyOn(window, "open").mockImplementation(() => {
    order.push("window.open");
    return popup as unknown as Window;
  });

  try {
    const connecting = connectMcpOauth("clx123");
    await vi.waitFor(() => expect(popupCallback).toBeTypeOf("function"));
    expect(order).toEqual(["expectOAuth", "window.open"]);
    expect(expectOAuth).toHaveBeenCalledWith({
      serverId: "clx123",
      state: "session-1",
      expectedIssuer,
      issRequired: true,
    });

    // Unverified refusals and mismatched/missing iss codes must be ignored without aborting.
    popupCallback?.({ serverId: "clx123", code: null, state: "session-1" });
    popupCallback?.({
      serverId: "clx123",
      code: null,
      state: "session-1",
      iss: "https://evil.example",
    });
    popupCallback?.({ serverId: "clx123", code: "bad", state: "session-1" });
    loopbackCallback?.({ code: "bad-lb", state: "session-1", iss: `${expectedIssuer}/` });
    expect(rpcMock.mcp.oauth.complete).not.toHaveBeenCalled();

    // A matching loopback callback completes and forwards `iss`.
    loopbackCallback?.({ code: "good-lb", state: "session-1", iss: expectedIssuer });
    await expect(connecting).resolves.toBe("connected");
    expect(rpcMock.mcp.oauth.complete).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-1",
      code: "good-lb",
      state: "session-1",
      iss: expectedIssuer,
    });
  } finally {
    delete window.rakazoDesktop;
  }
});

it("forwards iss from desktop mcpBrowser.onOAuthCallback to mcp.oauth.complete", async () => {
  let captured: ((callback: RakazoDesktopMcpOAuthCallback) => void) | undefined;
  rpcMock.mcp.oauth.begin.mockResolvedValue({
    status: "authorization_required",
    sessionId: "session-1",
    authorizationUrl,
    expectedIssuer,
    issRequired: true,
  });
  window.rakazoDesktop = {
    platform: "linux",
    mcpBrowser: {
      clear: vi.fn(),
      expectOAuth: vi.fn(async () => undefined),
      onOAuthCallback: (listener: (callback: RakazoDesktopMcpOAuthCallback) => void) => {
        captured = listener;
        return () => undefined;
      },
    },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  openPopup();

  try {
    const connecting = connectMcpOauth("clx123");
    await vi.waitFor(() => expect(captured).toBeTypeOf("function"));
    captured?.({ serverId: "clx123", code: "code-iss", state: "session-1", iss: expectedIssuer });
    await expect(connecting).resolves.toBe("connected");
    expect(rpcMock.mcp.oauth.complete).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-1",
      code: "code-iss",
      state: "session-1",
      iss: expectedIssuer,
    });
  } finally {
    delete window.rakazoDesktop;
  }
});

it("keeps raw Space ID at the legacy key across COOP refocus and concurrent same-server sign-ins while pruning expired entries", async () => {
  vi.useFakeTimers();
  try {
    localStorage.setItem(`${MCP_OAUTH_CHANNEL}:expired-session`, "space_old");
    localStorage.setItem(
      `${MCP_OAUTH_CHANNEL}:expect:expired-session`,
      JSON.stringify({
        expectedIssuer,
        issRequired: false,
        expiresAt: Date.now() - 1,
      }),
    );
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const popup = openPopup();
    const connecting = connectMcpOauth("clx123", "space_1");
    await vi.advanceTimersByTimeAsync(0);
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:expired-session`)).toBeNull();
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:expect:expired-session`)).toBeNull();
    // Raw Space ID stays at `${channel}:${state}` for rollback compatibility with previous web builds.
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:session-1`)).toBe("space_1");
    expect(
      JSON.parse(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:expect:session-1`) ?? "null"),
    ).toMatchObject({
      expectedIssuer,
      issRequired: false,
      expiresAt: expect.any(Number),
    });

    // Under COOP, Chromium reports popup.closed = true when the opener regains focus while the
    // provider window is still open. Keeping the expectation lets the callback page finish.
    popup.closed = true;
    await vi.advanceTimersByTimeAsync(500);
    await expect(connecting).resolves.toBe("cancelled");
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:session-1`)).toBe("space_1");
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:expect:session-1`)).not.toBeNull();

    // Starting a second sign-in for the same server (e.g. another tab) keeps both expectations
    // independently verifiable by `state`.
    rpcMock.mcp.oauth.begin.mockResolvedValueOnce({
      status: "authorization_required",
      sessionId: "session-2",
      authorizationUrl,
      expectedIssuer,
      issRequired: true,
    });
    const second = connectMcpOauth("clx123", "space_2");
    await vi.advanceTimersByTimeAsync(0);
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:session-1`)).toBe("space_1");
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:session-2`)).toBe("space_2");
    expect(
      JSON.parse(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:expect:session-1`) ?? "null"),
    ).toMatchObject({ expectedIssuer, issRequired: false });
    expect(
      JSON.parse(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:expect:session-2`) ?? "null"),
    ).toMatchObject({ expectedIssuer, issRequired: true });
    const callbackPage = new BroadcastChannel(MCP_OAUTH_CHANNEL);
    callbackPage.postMessage({ type: "mcp-oauth-complete", sessionId: "session-2" });
    callbackPage.close();
    await expect(second).resolves.toBe("connected");
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:session-2`)).toBeNull();
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:expect:session-2`)).toBeNull();
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:session-1`)).toBe("space_1");
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:expect:session-1`)).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps per-server popup and loopback capture on a previous desktop shell while signaling supportsIssuerCallback: false", async () => {
  let captured: ((callback: RakazoDesktopMcpOAuthCallback) => void) | undefined;
  rpcMock.mcp.oauth.begin.mockResolvedValue({
    status: "authorization_required",
    sessionId: "session-legacy",
    authorizationUrl,
    expectedIssuer,
    issRequired: false,
  });
  // Previous desktop shell exposes mcpBrowser.onOAuthCallback and oauth.onCallback,
  // but lacks expectOAuth (and strips RFC 9207 `iss` in main).
  window.rakazoDesktop = {
    platform: "darwin",
    mcpBrowser: {
      clear: vi.fn(),
      onOAuthCallback: (listener: (callback: RakazoDesktopMcpOAuthCallback) => void) => {
        captured = listener;
        return () => undefined;
      },
    },
    oauth: {
      onCallback: () => () => undefined,
    },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  openPopup();

  try {
    const connecting = connectMcpOauth("clx123");
    await vi.waitFor(() => expect(captured).toBeTypeOf("function"));
    expect(rpcMock.mcp.oauth.begin).toHaveBeenCalledWith({
      serverId: "clx123",
      redirectUri: `${window.location.origin}/mcp/oauth/callback`,
      capturesLoopback: true,
      supportsIssuerCallback: false,
    });
    expect(window.open).toHaveBeenCalledWith(
      authorizationUrl,
      "rakazo-mcp-signin:clx123",
      "popup,width=560,height=720",
    );

    // A wrong `iss` if present is still rejected; omitted `iss` completes cleanly.
    captured?.({
      serverId: "clx123",
      code: "bad",
      state: "session-legacy",
      iss: "https://evil.example",
    });
    expect(rpcMock.mcp.oauth.complete).not.toHaveBeenCalled();

    captured?.({ serverId: "clx123", code: "code-legacy", state: "session-legacy" });
    await expect(connecting).resolves.toBe("connected");
    expect(rpcMock.mcp.oauth.complete).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-legacy",
      code: "code-legacy",
      state: "session-legacy",
    });
  } finally {
    delete window.rakazoDesktop;
  }
});

it("clears desktop main expectation on blocked popup without cancelling live COOP popups", async () => {
  vi.useFakeTimers();
  const expectOAuth = vi.fn(async () => undefined);
  const cancelOAuth = vi.fn(async () => undefined);
  window.rakazoDesktop = {
    platform: "darwin",
    mcpBrowser: {
      clear: vi.fn(),
      expectOAuth,
      cancelOAuth,
      onOAuthCallback: () => () => undefined,
    },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  try {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const popup = openPopup();
    const connecting = connectMcpOauth("clx123");
    await vi.advanceTimersByTimeAsync(0);
    expect(expectOAuth).toHaveBeenCalledOnce();
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:session-1`)).toBeNull();

    // Renderer-side popup.closed may be a COOP false positive; main clears on BrowserWindow closed.
    popup.closed = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(connecting).resolves.toBe("cancelled");
    expect(cancelOAuth).not.toHaveBeenCalled();

    // Blocked popup never opens a BrowserWindow, so renderer clears main's expectation directly.
    vi.spyOn(window, "open").mockReturnValue(null);
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({
      ...window.location,
      origin: window.location.origin,
      assign,
    } as Location);
    await expect(connectMcpOauth("clx123")).resolves.toBe("cancelled");
    expect(cancelOAuth).toHaveBeenCalledWith("clx123", "session-1");
  } finally {
    vi.useRealTimers();
    delete window.rakazoDesktop;
  }
});

it("completes browser and desktop sign-ins when an earlier API omits expectedIssuer and issRequired", async () => {
  rpcMock.mcp.oauth.begin.mockResolvedValue({
    status: "authorization_required",
    sessionId: "session-old-api",
    authorizationUrl,
  });

  // 1. Browser popup stores the legacy plain Space ID entry so `/mcp/oauth/callback` accepts it.
  openPopup();
  const browserSignIn = connectMcpOauth("clx123", "space_a");
  await vi.waitFor(() =>
    expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:session-old-api`)).toBe("space_a"),
  );
  const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL);
  channel.postMessage({ type: "mcp-oauth-complete", sessionId: "session-old-api" });
  channel.close();
  await expect(browserSignIn).resolves.toBe("connected");
  expect(localStorage.getItem(`${MCP_OAUTH_CHANNEL}:session-old-api`)).toBeNull();

  // 2. Updated Electron shell registers a state-only expectation and completes with or without `iss`.
  const expectOAuth = vi.fn(async () => undefined);
  let captured: ((callback: RakazoDesktopMcpOAuthCallback) => void) | undefined;
  window.rakazoDesktop = {
    platform: "darwin",
    mcpBrowser: {
      clear: vi.fn(),
      expectOAuth,
      onOAuthCallback: (listener: (callback: RakazoDesktopMcpOAuthCallback) => void) => {
        captured = listener;
        return () => undefined;
      },
    },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  openPopup();
  try {
    const desktopSignIn = connectMcpOauth("clx123");
    await vi.waitFor(() => expect(captured).toBeTypeOf("function"));
    expect(expectOAuth).toHaveBeenCalledWith({
      serverId: "clx123",
      state: "session-old-api",
      issRequired: false,
    });
    captured?.({
      serverId: "clx123",
      code: "code-old-api",
      state: "session-old-api",
      iss: expectedIssuer,
    });
    await expect(desktopSignIn).resolves.toBe("connected");
    expect(rpcMock.mcp.oauth.complete).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-old-api",
      code: "code-old-api",
      state: "session-old-api",
      iss: expectedIssuer,
    });
  } finally {
    delete window.rakazoDesktop;
  }
});
