import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { runSsoFlow } from "./browser-sign-in";
import {
  cancelSsoFlow,
  completeSsoCallback,
  runSessionSsoFlow,
  SSO_CALLBACK_PATH,
} from "./sso-flow";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const result = { data: { url: "https://identity.example.test/authorize" }, error: null };

function desktopWindow() {
  const channels: FakeChannel[] = [];
  class FakeChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    close = vi.fn();
    postMessage = vi.fn((data: unknown) => {
      for (const channel of channels) {
        if (channel !== this && channel.name === this.name) channel.onmessage?.({ data });
      }
    });
    constructor(public name: string) {
      channels.push(this);
    }
  }
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  const popup = { closed: false, close: vi.fn(), location: { href: "about:blank" } };
  const location = {
    href: "https://rakazo.example.test/sign-in",
    origin: "https://rakazo.example.test",
    pathname: "/sign-in",
    search: "",
    assign: vi.fn(),
  };
  const open = vi.fn(() => popup);
  const close = vi.fn();
  vi.stubGlobal("window", { rakazoDesktop: {}, location, open, close });
  const begin = vi.fn(async (_disableRedirect: boolean, callbackURL: (url: string) => string) => {
    returnTo = callbackURL("/app");
    return result;
  });
  let returnTo = "";
  const land = (url = returnTo) => {
    const target = new URL(url);
    location.pathname = target.pathname;
    location.search = target.search;
    return completeSsoCallback();
  };
  return { popup, location, open, close, begin, channels, land, callback: () => returnTo };
}

type SsoResult = { nonce: string; url: string; signedIn?: boolean };

/** A desktop release that signs in through the browser, with no popup path to fall back to. */
function browserDesktop() {
  const events = new EventTarget();
  const reports: { name: string; attempt: string; at: number }[] = [];
  const fetch = async (_url: string, init: RequestInit) => {
    reports.push(JSON.parse(String(init.body)));
    throw new Error("Telemetry offline");
  };
  const location = {
    href: "https://rakazo.example.test/sign-in",
    origin: "https://rakazo.example.test",
    pathname: "/sign-in",
    search: "",
    assign: vi.fn(),
  };
  let listener: ((result: SsoResult) => void) | undefined;
  const sso = {
    prepare: vi.fn(async () => ({ nonce: "attempt", challenge: "challenge_1" })),
    open: vi.fn<(authorizationUrl: string, nonce: string) => Promise<void>>(async () => undefined),
    cancel: vi.fn<(nonce: string) => Promise<void>>(async () => undefined),
    onComplete: vi.fn((next: (result: SsoResult) => void) => {
      listener = next;
      return () => {
        // Like the preload, unsubscribing removes only this attempt's listener.
        if (listener === next) listener = undefined;
      };
    }),
  };
  vi.stubGlobal(
    "BroadcastChannel",
    vi.fn(() => {
      throw new Error("the popup path must not run");
    }),
  );
  vi.stubGlobal("window", {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    rakazoDesktop: { sso },
    fetch,
    location,
    open: vi.fn(),
    close: vi.fn(),
  });
  let returnTo = "";
  const begin = vi.fn(async (_disableRedirect: boolean, callbackURL: (url: string) => string) => {
    returnTo = callbackURL("/app");
    return result;
  });
  return {
    location,
    sso,
    begin,
    callback: () => returnTo,
    reports,
    hide: () => events.dispatchEvent(new Event("pagehide")),
    listening: () => listener !== undefined,
    complete: (returned: SsoResult) => listener?.(returned),
  };
}

it("uses the normal redirect and unchanged callbacks on web", async () => {
  vi.stubGlobal("window", {});
  const begin = vi.fn(async (disableRedirect, callbackURL) => {
    expect(disableRedirect).toBe(false);
    expect(callbackURL("/app")).toBe("/app");
    return result;
  });
  await expect(runSsoFlow(begin, ["/app"])).resolves.toBe(result);
});

it.each(["/app", "/onboarding", "/app?settings=account", "/sign-in?error=SSO_UNAVAILABLE"])(
  "finishes desktop SSO through the landing page at %s despite a COOP-severed popup",
  async (callback) => {
    vi.useFakeTimers();
    const { popup, location, open, close, channels, land } = desktopWindow();
    popup.closed = true;
    let landing = "";
    const flow = runSsoFlow(
      async (disableRedirect, callbackURL) => {
        expect(disableRedirect).toBe(true);
        landing = callbackURL(callback.split("?error=")[0] ?? "");
        return result;
      },
      ["/app", "/onboarding", "/sign-in"],
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(open).toHaveBeenCalledWith("about:blank", "rakazo-sso-oauth", expect.any(String));
    expect((popup as { opener?: unknown }).opener).toBeNull();
    expect(popup.location.href).toBe(result.data.url);
    expect(location.assign).not.toHaveBeenCalled();
    if (callback.includes("?error=")) landing += "&error=SSO_UNAVAILABLE";
    expect(land(landing)).toBe(true);
    await expect(flow).resolves.toBe(result);
    expect(location.assign).toHaveBeenCalledWith(`https://rakazo.example.test${callback}`);
    expect(close).toHaveBeenCalled();
    expect(popup.close).toHaveBeenCalled();
    expect(channels[0]?.close).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("ignores spoofed messages, mismatched nonces, foreign URLs and unrelated paths", async () => {
  vi.useFakeTimers();
  const { begin, channels, callback, land, location } = desktopWindow();
  const flow = runSsoFlow(begin, ["/app"]);
  await vi.advanceTimersByTimeAsync(0);
  const nonce = new URL(callback()).searchParams.get("nonce");
  for (const data of [
    null,
    {},
    { type: "mcp-oauth-complete", nonce },
    { type: "sso-complete", nonce: "another-attempt", url: "https://rakazo.example.test/app" },
    { type: "sso-complete", nonce, url: "https://other.example.test/app" },
    { type: "sso-complete", nonce, url: "https://rakazo.example.test/unrelated" },
    { type: "sso-complete", nonce, url: "invalid" },
  ])
    channels[0]?.onmessage?.({ data });
  const wrongAttempt = new URL(callback());
  wrongAttempt.searchParams.set("nonce", "another-attempt");
  land(wrongAttempt.href);
  expect(location.assign).not.toHaveBeenCalled();
  land();
  await flow;
});

it.each([false, true])("bounds abandoned desktop SSO with a closed handle: %s", async (closed) => {
  vi.useFakeTimers();
  const { popup, begin, channels, location } = desktopWindow();
  const failure = expect(runSsoFlow(begin, ["/app"])).rejects.toThrow("Could not continue");
  await vi.advanceTimersByTimeAsync(250);
  popup.closed = closed;
  await vi.advanceTimersByTimeAsync(5 * 60_000 - 251);
  expect(popup.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await failure;
  expect(popup.close).toHaveBeenCalledOnce();
  expect(channels[0]?.close).toHaveBeenCalledOnce();
  expect(location.assign).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("closes the blank popup on server errors or unsafe provider URLs", async () => {
  const { popup, open, channels } = desktopWindow();
  const failure = { data: null, error: { code: "SSO_UNAVAILABLE" } };
  await expect(runSsoFlow(async () => failure, ["/app"])).resolves.toBe(failure);
  await expect(
    runSsoFlow(
      async () => ({ data: { url: "http://identity.example.test" }, error: null }),
      ["/app"],
    ),
  ).rejects.toThrow();
  await expect(
    runSsoFlow(async () => {
      throw new Error("unavailable");
    }, ["/app"]),
  ).rejects.toThrow();
  expect(open).toHaveBeenCalledTimes(3);
  expect(popup.close).toHaveBeenCalledTimes(3);
  expect(channels.every((channel) => channel.close.mock.calls.length === 1)).toBe(true);
});

it("reports a blocked popup and closes the channel", async () => {
  const { open, begin, channels } = desktopWindow();
  open.mockReturnValue(null as never);
  await expect(runSsoFlow(begin, ["/app"])).rejects.toThrow("Could not continue");
  expect(channels[0]?.close).toHaveBeenCalled();
});

it("only broadcasts well-formed same-origin callback landings", () => {
  const { land, channels } = desktopWindow();
  expect(completeSsoCallback()).toBe(false);
  for (const query of [
    "",
    "?nonce=attempt",
    "?nonce=attempt&returnTo=invalid",
    "?nonce=attempt&returnTo=https://other.example.test/app",
    `?nonce=attempt&returnTo=https://rakazo.example.test${SSO_CALLBACK_PATH}`,
  ]) {
    expect(land(`https://rakazo.example.test${SSO_CALLBACK_PATH}${query}`)).toBe(true);
  }
  expect(channels).toHaveLength(0);
});

it("completes desktop SSO without crypto.randomUUID, as on a plain-HTTP server", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("crypto", {
    getRandomValues: (bytes: Uint8Array) => {
      bytes.fill(5);
      return bytes;
    },
  });
  const desktop = desktopWindow();
  let landing = "";
  const flow = runSsoFlow(
    async (_disableRedirect: boolean, callbackURL: (url: string) => string) => {
      landing = callbackURL("/app");
      return result;
    },
    ["/app"],
  );
  await vi.advanceTimersByTimeAsync(30_000);
  expect(landing).toMatch(/[?&]nonce=/);
  expect(new URL(landing).searchParams.get("nonce")).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(desktop.popup.location.href).toBe(result.data.url);
  desktop.land(landing);
  await expect(flow).resolves.toBe(result);
  expect(desktop.location.assign).toHaveBeenCalledWith("https://rakazo.example.test/app");
});

it("opens synchronously before beginning authorization", async () => {
  const { open, popup } = desktopWindow();
  await expect(
    runSsoFlow(async () => {
      expect(open).toHaveBeenCalledWith("about:blank", "rakazo-sso-oauth", expect.any(String));
      expect(popup.location.href).toBe("about:blank");
      return { data: null, error: { code: "SSO_UNAVAILABLE" } };
    }, ["/app"]),
  ).resolves.toMatchObject({ error: { code: "SSO_UNAVAILABLE" } });
});

it.each([false, true])(
  "retry cancels an old attempt even while begin is pending: %s",
  async (pending) => {
    vi.useFakeTimers();
    const { begin, popup, channels, land, location } = desktopWindow();
    const finish = deferred<typeof result>();
    const first = runSsoFlow(pending ? () => finish.promise : begin, ["/app"]);
    await vi.advanceTimersByTimeAsync(0);
    const second = runSsoFlow(begin, ["/app"]);
    await expect(first).resolves.toEqual({ data: null, error: null });
    expect(popup.close).toHaveBeenCalledTimes(1);
    expect(channels[0]?.close).toHaveBeenCalled();
    if (pending)
      finish.resolve({ data: { url: "https://stale.example.test/authorize" }, error: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(popup.location.href).toBe(result.data.url);
    channels[0]?.onmessage?.({
      data: { type: "sso-complete", nonce: "old", url: "https://rakazo.example.test/app" },
    });
    expect(location.assign).not.toHaveBeenCalled();
    land();
    await second;
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("times out a never-resolving begin and cleans up the blank popup", async () => {
  vi.useFakeTimers();
  const { popup, channels, location } = desktopWindow();
  const flow = runSsoFlow(() => new Promise(() => undefined), ["/app"]);
  const failure = expect(flow).rejects.toThrow("Could not continue");
  await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
  expect(popup.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await failure;
  expect(popup.close).toHaveBeenCalledOnce();
  expect(channels[0]?.close).toHaveBeenCalledOnce();
  expect(channels[0]?.onmessage).toBeNull();
  expect(location.assign).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("includes authorization time in the callback deadline", async () => {
  vi.useFakeTimers();
  const { popup } = desktopWindow();
  const flow = runSsoFlow(
    () => new Promise((resolve) => setTimeout(() => resolve(result), 60_000)),
    ["/app"],
  );
  const failure = expect(flow).rejects.toThrow("Could not continue");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(popup.location.href).toBe(result.data.url);
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  await failure;
  expect(popup.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ["/app", "/app", "desktop_sso_completed"],
  ["/onboarding", "/onboarding", "desktop_sso_completed"],
  ["/sign-in", "/sign-in?error=SESSION_INSTALL_FAILED", "desktop_sso_return_failed"],
  ["/sign-in", "/sign-in?error=access_denied", "desktop_sso_return_failed"],
  ["/sign-in", "/sign-in?error=INVALID_SIGN_IN_CODE", "desktop_sso_invalid_code"],
])("finishes desktop SSO in the browser and lands on %s", async (callback, landing, outcome) => {
  const desktop = browserDesktop();
  let built = "";
  const flow = runSsoFlow(
    async (disableRedirect, callbackURL) => {
      expect(disableRedirect).toBe(true);
      built = callbackURL(callback);
      return result;
    },
    ["/app", "/onboarding", "/sign-in"],
  );
  await vi.waitFor(() => expect(desktop.sso.open).toHaveBeenCalledOnce());
  const nonce = new URL(built).searchParams.get("nonce");
  expect(built).toBe(
    `rakazo://sso?nonce=${nonce}&returnTo=${encodeURIComponent(`https://rakazo.example.test${callback}`)}&challenge=challenge_1`,
  );
  expect(desktop.sso.open).toHaveBeenCalledExactlyOnceWith(result.data.url, nonce);
  expect(desktop.listening()).toBe(true);
  expect(desktop.location.assign).not.toHaveBeenCalled();

  desktop.complete({ nonce: nonce!, url: `https://rakazo.example.test${landing}` });

  await expect(flow).resolves.toBe(result);
  expect(desktop.location.assign).toHaveBeenCalledExactlyOnceWith(
    `https://rakazo.example.test${landing}`,
  );
  expect(desktop.listening()).toBe(false);
  desktop.hide();
  const attempt = desktop.reports[0]?.attempt;
  expect(attempt).not.toBe(nonce);
  expect(desktop.reports.every(({ at }, i) => i === 0 || at > desktop.reports[i - 1]!.at)).toBe(
    true,
  );
  expect(desktop.reports.map(({ name, attempt }) => ({ name, attempt }))).toEqual([
    { name: "desktop_sso_started", attempt },
    { name: "desktop_sso_callback_received", attempt },
    { name: outcome, attempt },
  ]);
  expect(desktop.sso.cancel).toHaveBeenCalledExactlyOnceWith(nonce);
  expect(window.open).not.toHaveBeenCalled();
});

it.each([
  [true, "desktop_sso_completed"],
  [false, "desktop_sso_return_failed"],
  [undefined, "desktop_sso_return_ambiguous"],
] as const)(
  "separates a destination error from desktop sign-in status %s",
  async (signedIn, outcome) => {
    const desktop = browserDesktop();
    const destination = "/onboarding?plans=1&error=access_denied";
    const flow = runSsoFlow(
      async (_, callbackURL) => {
        callbackURL(destination);
        return result;
      },
      ["/onboarding", "/sign-in"],
    );
    await vi.waitFor(() => expect(desktop.sso.open).toHaveBeenCalledOnce());
    desktop.complete({
      nonce: "attempt",
      url: new URL(destination, desktop.location.origin).href,
      signedIn,
    });
    await flow;
    expect(desktop.reports.at(-1)?.name).toBe(outcome);
    expect(desktop.location.assign).toHaveBeenCalledWith(
      desktop.location.origin + (signedIn ? destination : "/sign-in?plans=1&error=access_denied"),
    );
  },
);

it("keeps the chooser open when the desktop provider is not linked", async () => {
  const desktop = browserDesktop();
  const flow = runSsoFlow(desktop.begin, ["/app", "/sign-in"]);
  await vi.waitFor(() => expect(desktop.sso.open).toHaveBeenCalledOnce());
  desktop.complete({
    nonce: "attempt",
    url: `${desktop.location.origin}/sign-in?error=account_not_linked`,
    signedIn: false,
  });
  await expect(flow).resolves.toMatchObject({ error: { code: "account_not_linked" } });
  expect(desktop.location.assign).not.toHaveBeenCalled();
  expect(desktop.reports.at(-1)?.name).toBe("desktop_sso_account_not_linked");
});

it("distinguishes a rate limit from a desktop setup failure", async () => {
  const desktop = browserDesktop();
  const result = { data: null, error: { status: 429 } };
  await expect(runSsoFlow(async () => result, ["/app"])).resolves.toBe(result);
  expect(desktop.reports.at(-1)?.name).toBe("desktop_sso_rate_limited");
  expect(desktop.sso.open).not.toHaveBeenCalled();
});

it("ignores browser returns for other attempts, other origins and pages this flow does not end on", async () => {
  const desktop = browserDesktop();
  const flow = runSsoFlow(desktop.begin, ["/app"]);
  await vi.waitFor(() => expect(desktop.sso.open).toHaveBeenCalledOnce());
  const nonce = new URL(desktop.callback()).searchParams.get("nonce");
  for (const returned of [
    { nonce: "another-attempt", url: "https://rakazo.example.test/app" },
    { nonce, url: "https://other.example.test/app" },
    { nonce, url: "https://rakazo.example.test/unrelated" },
    { nonce, url: "invalid" },
  ])
    desktop.complete(returned as SsoResult);
  expect(desktop.location.assign).not.toHaveBeenCalled();

  desktop.complete({ nonce: nonce!, url: "https://rakazo.example.test/app" });
  await flow;
  expect(desktop.location.assign).toHaveBeenCalledOnce();
  expect(desktop.reports.map((r) => r.name)).toEqual([
    "desktop_sso_started",
    "desktop_sso_callback_received",
    "desktop_sso_completed",
  ]);
});

it("a desktop that cannot open the browser fails the sign-in with the app's own advice, and ends the attempt", async () => {
  const desktop = browserDesktop();
  desktop.sso.open.mockRejectedValue(
    new Error(
      "Error invoking remote method 'desktop.sso.open': Error: Could not open browser sign-in. Close other sign-in attempts and retry.",
    ),
  );

  await expect(runSsoFlow(desktop.begin, ["/app"])).resolves.toEqual({
    data: null,
    error: { message: "Could not open browser sign-in. Close other sign-in attempts and retry." },
  });

  expect(desktop.sso.cancel).toHaveBeenCalledExactlyOnceWith(
    new URL(desktop.callback()).searchParams.get("nonce"),
  );
  expect(desktop.listening()).toBe(false);
  expect(desktop.location.assign).not.toHaveBeenCalled();
  expect(desktop.reports.at(-1)?.name).toBe("desktop_sso_handoff_failed");
});

it("a failure the app cannot name lands as the generic problem, not as Electron's wording", async () => {
  const desktop = browserDesktop();
  desktop.sso.open.mockRejectedValue(
    new Error("Error invoking remote method 'desktop.sso.open': Error: boom"),
  );

  // Technical detail is replaced by copy on the sign-in page; only a human message passes through.
  await expect(runSsoFlow(desktop.begin, ["/app"])).resolves.toMatchObject({
    data: null,
    error: { message: "boom" },
  });
});

it.each<[string[], string]>([
  [["/app", "/sign-in"], "/sign-in?error=INVALID_SIGN_IN_CODE"],
  [["/app"], "/app?error=INVALID_SIGN_IN_CODE"],
])(
  "a refusal the app names on a page that needs a session lands on the sign-in page when the flow allows it (%j)",
  async (callbacks, landing) => {
    const desktop = browserDesktop();
    const flow = runSsoFlow(desktop.begin, callbacks);
    await vi.waitFor(() => expect(desktop.sso.open).toHaveBeenCalledOnce());

    desktop.complete({
      nonce: "attempt",
      url: "https://rakazo.example.test/app?error=INVALID_SIGN_IN_CODE",
    });

    await flow;
    expect(desktop.location.assign).toHaveBeenCalledExactlyOnceWith(
      `https://rakazo.example.test${landing}`,
    );
  },
);

it("keeps the popup for a flow whose callback must see the app's own session, even with the browser bridge", async () => {
  vi.useFakeTimers();
  const { sso } = browserDesktop();
  const { begin, land, location, open } = desktopWindow();
  (window as { rakazoDesktop: unknown }).rakazoDesktop = { sso };

  const flow = runSessionSsoFlow(begin, ["/app"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(sso.prepare).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledOnce();
  expect(land()).toBe(true);

  await expect(flow).resolves.toBe(result);
  expect(location.assign).toHaveBeenCalledExactlyOnceWith("https://rakazo.example.test/app");
});

it("a server error or an unsafe provider page never reaches the browser", async () => {
  const desktop = browserDesktop();
  const failure = { data: null, error: { code: "SSO_UNAVAILABLE" } };
  await expect(runSsoFlow(async () => failure, ["/app"])).resolves.toBe(failure);
  await expect(
    runSsoFlow(
      async () => ({ data: { url: "http://identity.example.test" }, error: null }),
      ["/app"],
    ),
  ).rejects.toThrow("Could not continue");
  expect(desktop.sso.open).not.toHaveBeenCalled();
  expect(desktop.sso.cancel).toHaveBeenCalledTimes(2);
  expect(desktop.sso.onComplete).toHaveBeenCalledTimes(2);
  expect(desktop.reports.at(-1)?.name).toBe("desktop_sso_setup_failed");
});

it("times out a browser sign-in that never returns, and ends the attempt in the app", async () => {
  vi.useFakeTimers();
  const desktop = browserDesktop();
  desktop.sso.open.mockReturnValue(new Promise(() => undefined));
  const flow = runSsoFlow(desktop.begin, ["/app"]);
  const failure = expect(flow).rejects.toThrow("Could not continue");
  await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
  expect(desktop.sso.cancel).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await failure;
  expect(desktop.sso.cancel).toHaveBeenCalledExactlyOnceWith(
    new URL(desktop.callback()).searchParams.get("nonce"),
  );
  expect(desktop.listening()).toBe(false);
  expect(desktop.location.assign).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  expect(desktop.reports.map((r) => r.name)).toEqual([
    "desktop_sso_started",
    "desktop_sso_timed_out",
  ]);
});

it("records the matching return even if the native exchange stalls", async () => {
  vi.useFakeTimers();
  const desktop = browserDesktop();
  let callback: ((nonce: string) => void) | undefined;
  const unsubscribe = vi.fn();
  Object.assign(desktop.sso, {
    onCallback(listener: (nonce: string) => void) {
      callback = listener;
      return unsubscribe;
    },
  });
  const flow = runSsoFlow(desktop.begin, ["/app"]);
  const failure = expect(flow).rejects.toThrow("Could not continue");
  await vi.advanceTimersByTimeAsync(0);
  callback?.("other");
  callback?.("attempt");
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await failure;
  expect(desktop.reports.map((r) => r.name)).toEqual([
    "desktop_sso_started",
    "desktop_sso_callback_received",
    "desktop_sso_timed_out",
  ]);
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("reports document exit immediately and only once while browser sign-in is pending", async () => {
  const desktop = browserDesktop();
  const flow = runSsoFlow(desktop.begin, ["/app"]);
  await vi.waitFor(() => expect(desktop.sso.open).toHaveBeenCalledOnce());
  desktop.hide();
  expect(desktop.reports.at(-1)?.name).toBe("desktop_sso_cancelled");
  await expect(flow).resolves.toEqual({ data: null, error: null });
  expect(desktop.reports).toHaveLength(2);
  expect(desktop.sso.cancel).toHaveBeenCalledOnce();
});

it("releases a native attempt prepared after the user left sign-in", async () => {
  const desktop = browserDesktop();
  const pending = deferred<{ nonce: string; challenge: string }>();
  desktop.sso.prepare.mockReturnValueOnce(pending.promise);
  const flow = runSsoFlow(desktop.begin, ["/app"]);
  cancelSsoFlow();
  await expect(flow).resolves.toEqual({ data: null, error: null });
  pending.resolve({ nonce: "late", challenge: "challenge" });
  await flush();
  expect(desktop.sso.cancel).toHaveBeenCalledExactlyOnceWith("late");
  expect(desktop.begin).not.toHaveBeenCalled();
});

it("leaving the page cancels the browser attempt, so its late return cannot sign in", async () => {
  const desktop = browserDesktop();
  const flow = runSsoFlow(desktop.begin, ["/app"]);
  await vi.waitFor(() => expect(desktop.sso.open).toHaveBeenCalledOnce());

  cancelSsoFlow();

  await expect(flow).resolves.toEqual({ data: null, error: null });
  expect(desktop.sso.cancel).toHaveBeenCalledExactlyOnceWith(
    new URL(desktop.callback()).searchParams.get("nonce"),
  );
  expect(desktop.listening()).toBe(false);
  expect(desktop.location.assign).not.toHaveBeenCalled();
  expect(desktop.reports.map((r) => r.name)).toEqual([
    "desktop_sso_started",
    "desktop_sso_cancelled",
  ]);
});

it("retry cancels the attempt before it, even while begin is pending", async () => {
  const desktop = browserDesktop();
  const finish = deferred<typeof result>();
  const first = runSsoFlow(() => finish.promise, ["/app"]);
  const second = runSsoFlow(desktop.begin, ["/app"]);
  await expect(first).resolves.toEqual({ data: null, error: null });
  // The attempt the app is told to forget is the one that was cancelled.
  expect(desktop.sso.cancel).toHaveBeenCalledOnce();
  const firstNonce = desktop.sso.cancel.mock.calls[0]![0];

  finish.resolve({ data: { url: "https://stale.example.test/authorize" }, error: null });
  await vi.waitFor(() => expect(desktop.sso.open).toHaveBeenCalledOnce());
  expect(desktop.sso.open).not.toHaveBeenCalledWith(
    "https://stale.example.test/authorize",
    expect.anything(),
  );
  const nonce = desktop.sso.open.mock.calls[0]![1];
  desktop.complete({ nonce: firstNonce, url: "https://rakazo.example.test/app" });
  expect(desktop.location.assign).not.toHaveBeenCalled();
  desktop.complete({ nonce, url: "https://rakazo.example.test/app" });
  await expect(second).resolves.toBe(result);
  expect(desktop.location.assign).toHaveBeenCalledExactlyOnceWith(
    "https://rakazo.example.test/app",
  );
});
