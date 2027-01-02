// @vitest-environment ctrl-dom
import { googlePlaySubscriptionsUrl } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BillingScreen from "../../app/(settings)/billing";
import { defaultApiBase } from "../api/endpoint";
import { formRead, queryClient, rpcQuery } from "../query/query";
import { openFromSettingsSheet } from "../settings/settings-sheet";
import { AccessGate, AppAccess, useAppAccess } from "./access-gate";

const mocks = vi.hoisted(() => ({
  apiBase: "https://app.example.test",
  selectedSpace: "space-1",
  focused: true,
  session: { generation: 1, ready: 1 },
  sessionChanged: new Set<() => void>(),
  locale: "en-US",
  rpc: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  snapshot: vi.fn(async () => ({ ok: true, value: "test" })),
  returning: vi.fn(),
  alert: vi.fn(),
  openAuthSessionAsync: vi.fn(async () => ({ type: "dismiss" })),
  platform: { OS: "ios" },
  openURL: vi.fn(),
  /** Null in a build made before in-app purchases. */
  storefront: null as string | null,
  endTrialOffer: null as {
    productId: string;
    offerToken: string;
    price: string;
    trial: boolean;
  } | null,
  endStoreTrial: vi.fn(),
}));
vi.mock("../platform/app-version", () => ({ analyticsAppVersion: () => undefined }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../i18n/i18n", () => ({ useDateLocale: () => mocks.locale }));
vi.mock("./store-purchase", () => ({
  storeLibrary: async () =>
    mocks.storefront && {
      initConnection: async () => true,
      getStorefront: async () => mocks.storefront,
    },
  storeEndTrialOffer: async () => mocks.endTrialOffer,
  endStoreTrial: (...args: unknown[]) => mocks.endStoreTrial(...args),
}));
vi.mock("./referral", () => ({ rememberReferral: vi.fn(), forgetReferrals: vi.fn() }));
vi.mock("../settings/settings-sheet", () => ({ openFromSettingsSheet: vi.fn() }));
vi.mock("expo-web-browser", () => ({ openAuthSessionAsync: mocks.openAuthSessionAsync }));
vi.mock("expo-router", () => ({
  useRouter: () => ({ replace: mocks.replace, push: mocks.push }),
  useIsFocused: () => mocks.focused,
  useFocusEffect: (callback: () => undefined | (() => void)) => {
    useEffect(() => callback(), [callback]);
  },
}));
vi.mock("../api/api", () => ({
  rpc: mocks.rpc,
  subscribeSpaceSelection: () => () => {},
  currentApiBase: () => mocks.apiBase,
  selectedSpaceId: () => mocks.selectedSpace,
  captureApiRequestContext: async (spaceId: string | null = mocks.selectedSpace) => ({
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
}));
vi.mock("../api/session", () => ({
  currentReadySessionGeneration: () => mocks.session.ready,
  currentSessionGeneration: () => mocks.session.generation,
  subscribeSessionGeneration: (listener: () => void) => {
    mocks.sessionChanged.add(listener);
    return () => mocks.sessionChanged.delete(listener);
  },
  settledSessionSnapshot: mocks.snapshot,
}));
vi.mock("../auth/returning-user", () => ({ hasSignedInBefore: mocks.returning }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/settings/settings-group", () => ({
  useStackedSettings: () => false,
  SettingsGroup: ({ children, footer }: { children?: ReactNode; footer?: string }) => (
    <div>
      {children}
      <small>{footer}</small>
    </div>
  ),
  SettingsRow: ({
    title,
    value,
    onPress,
    disabled,
  }: {
    title: string;
    value?: string;
    onPress?: () => void;
    disabled?: boolean;
  }) =>
    onPress ? (
      <button type="button" disabled={disabled} onClick={onPress}>
        {title}
      </button>
    ) : (
      <p>
        {title}
        {value == null ? null : ` ${value}`}
      </p>
    ),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View,
    ScrollView: View,
    Text: View,
    Alert: { alert: mocks.alert },
    Linking: { openURL: mocks.openURL },
    Platform: mocks.platform,
    Share: { share: vi.fn() },
    StyleSheet: { create: (styles: unknown) => styles },
  };
});

// Cache updates reach the screen inside act instead of on a later timer.
notifyManager.setScheduler((callback) => callback());

const status = {
  state: "active",
  access: true,
  canManage: true,
  hasCustomer: true,
  funding: "credits",
  balanceUsd: 0,
  monthlyAmountCents: null,
  creditPurchasesEnabled: true,
  referral: null,
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient.clear();
  mocks.apiBase = "https://app.example.test";
  mocks.selectedSpace = "space-1";
  mocks.focused = true;
  mocks.session = { generation: 1, ready: 1 };
  mocks.locale = "en-US";
  mocks.platform.OS = "ios";
  mocks.storefront = null;
  mocks.endTrialOffer = null;
  mocks.endStoreTrial.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function render() {
  await act(async () => root.render(<BillingScreen />));
}
function button(label: string) {
  const match = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!match) throw new Error(`Missing ${label}`);
  return match;
}
const sent = (method: string) => mocks.rpc.mock.calls.filter(([name]) => name === method);

it.each([
  ["de-DE", 1234.5, "123.450 credits"],
  ["en-US", 1234.5, "123,450 credits"],
  ["de-DE", undefined, "0 credits"],
])("formats available credits in %s for %s", async (locale, balanceUsd, amount) => {
  mocks.locale = locale;
  mocks.rpc.mockImplementation(async (method: string) => {
    if (method === "billing/status") return { ...status, balanceUsd };
    throw new Error(`Unexpected ${method}`);
  });

  await render();

  const rows = [...container.querySelectorAll("p")].map((row) => row.textContent);
  expect(rows).toContain(`Available credits ${amount}`);
});

it("opens the portal once for a double tap and refreshes the status in the Space it opened in", async () => {
  mocks.platform.OS = "android";
  const portal = deferred<{ url: string }>();
  mocks.rpc.mockImplementation(async (method: string) => {
    if (method === "billing/status") return status;
    if (method === "billing/portal") return portal.promise;
    if (method === "billing/refresh") return { ...status, balanceUsd: 5 };
    throw new Error(`Unexpected ${method}`);
  });
  await render();
  await act(async () => {
    button("Manage billing").click();
    button("Manage billing").click();
  });
  expect(button("Manage billing").disabled).toBe(true);
  await act(async () => portal.resolve({ url: "https://billing.example.test/portal" }));
  await vi.waitFor(() => expect(sent("billing/refresh")).toHaveLength(1));
  expect(sent("billing/portal")).toHaveLength(1);
  expect(mocks.openAuthSessionAsync).toHaveBeenCalledTimes(1);
  const [, , options] = sent("billing/refresh")[0] ?? [];
  expect(options.requestContext.headers["x-rakazo-space-id"]).toBe("space-1");
  await vi.waitFor(() => expect(container.textContent).toContain("Available credits"));
  expect(button("Manage billing").disabled).toBe(false);
});

it.each([
  [{ state: "active" }, "Cancel plan", false],
  [{ state: "trialing" }, "Cancel trial", false],
  [{ state: "trialing", cancelAtPeriodEnd: true }, null, false],
  [{ state: "active", canManage: false }, null, true],
  [{ state: "none", canManage: false }, null, false],
])("offers to cancel a live plan to its owner only: %o", async (overrides, label, note) => {
  mocks.platform.OS = "android";
  const shown = { ...status, ...overrides };
  mocks.rpc.mockImplementation(async (method: string) => {
    if (method === "billing/status" || method === "billing/refresh") return shown;
    if (method === "billing/portal") return { url: "https://billing.example.test/cancel" };
    throw new Error(`Unexpected ${method}`);
  });
  await render();

  const offered = [...container.querySelectorAll("button")]
    .map((candidate) => candidate.textContent)
    .filter((text) => text?.startsWith("Cancel "));
  expect(offered).toEqual(label ? [label] : []);
  expect(container.textContent?.includes("Only the organization owner can")).toBe(note);
  if (!label) return;
  await act(async () => button(label).click());
  await vi.waitFor(() => expect(sent("billing/refresh")).toHaveLength(1));
  expect(sent("billing/portal")[0]?.[1]).toEqual({ client: "mobile", flow: "cancel" });
});

it("says the card was not charged when the server refuses payment", async () => {
  mocks.rpc.mockImplementation(async (method: string) => {
    if (method === "billing/status") return status;
    throw Object.assign(new Error("Payment required"), { status: 402 });
  });
  await render();
  await act(async () => button("Manage billing").click());
  await vi.waitFor(() => expect(mocks.alert).toHaveBeenCalledWith("Your card was not charged"));
  expect(button("Manage billing").disabled).toBe(false);
});

it("does not alert over another page when the status read fails after leaving", async () => {
  const read = deferred<typeof status>();
  mocks.rpc.mockImplementation(async (method: string) => {
    if (method === "billing/status") return read.promise;
    throw new Error(`Unexpected ${method}`);
  });
  await render();
  mocks.focused = false;
  await render();
  await act(async () => read.reject(new Error("offline")));
  await act(async () => queryClient.cancelQueries());
  expect(mocks.alert).not.toHaveBeenCalled();
});

it.each(["none", "trialing"])(
  "allows plans but hides top-ups on Android with plan state %s",
  async (state) => {
    mocks.platform.OS = "android";
    mocks.rpc.mockImplementation(async (method: string) => {
      if (method === "billing/status")
        return {
          ...status,
          state,
          access: state !== "none",
          monthlyAmountCents: state === "none" ? null : 2000,
        };
      throw new Error(`Unexpected ${method}`);
    });
    await render();
    expect(container.textContent).toContain("Available credits");
    expect(container.textContent).toContain("Manage billing");
    expect(container.textContent).not.toContain("Add credits");
  },
);

it.each([
  [googlePlaySubscriptionsUrl("com.example.app"), true],
  ["https://billing.example.test/portal", false],
] as const)("only opens the Play subscription manager on Android (%s)", async (url, opens) => {
  mocks.platform.OS = "android";
  mocks.rpc.mockImplementation(async (method: string) => {
    if (method === "billing/status") return { ...status, storeManaged: true };
    if (method === "billing/portal") return { url };
    if (method === "billing/refresh") return status;
    throw new Error(`Unexpected ${method}`);
  });
  await render();
  await act(async () => button("Manage billing").click());
  await vi.waitFor(() => expect(sent("billing/refresh")).toHaveLength(1));
  expect(mocks.openAuthSessionAsync).not.toHaveBeenCalled();
  expect(mocks.openURL.mock.calls).toEqual(opens ? [[url]] : []);
});

it("lets Android owners choose a plan even without a Play offer", async () => {
  mocks.platform.OS = "android";
  mocks.rpc.mockImplementation(async (method: string) => {
    if (method === "billing/status")
      return { ...status, access: false, state: "none", hasCustomer: false };
    throw new Error(`Unexpected ${method}`);
  });
  await render();
  const actions = container.querySelectorAll("button");
  expect(actions).toHaveLength(1);
  await act(async () => actions[0]!.click());
  expect(openFromSettingsSheet).toHaveBeenCalledWith(expect.anything(), "/paywall?dismissible=1");
  expect(mocks.openAuthSessionAsync).not.toHaveBeenCalled();
});

it.each([
  ["USA", true],
  ["DEU", false],
] as const)(
  "keeps plan changes available on the %s storefront with web extras enabled: %s",
  async (storefront, web) => {
    mocks.storefront = storefront;
    mocks.rpc.mockImplementation(async (method: string) => {
      if (method === "billing/status") return status;
      throw new Error(`Unexpected ${method}`);
    });
    await render();
    await vi.waitFor(() => expect(queryClient.getQueryData(["web-checkout"])).toBe(web));
    await act(async () => {});
    expect(container.textContent).toContain("Change plan");
    expect(container.textContent?.includes("Add credits")).toBe(web);
    // An existing web subscriber can still cancel or fix a card anywhere.
    expect(container.textContent).toContain("Manage billing");
  },
);

vi.mock("../../components/ui/loading-indicator", () => ({ LoadingIndicator: () => null }));
vi.mock("../../components/ui/unavailable-state", () => ({
  UnavailableState: (props: { title: string; detail?: string; children?: ReactNode }) => (
    <div>
      <h1>{props.title}</h1>
      <p>{props.detail}</p>
      {props.children}
    </div>
  ),
}));
vi.mock("../native/native", () => ({ native: {}, useThemedStyles: () => ({}) }));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button type="button" disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));

function ProtectedRoute({ route = "thread" }: { route?: string }) {
  const access = useAppAccess();
  return (
    <AppAccess.Provider value={access}>
      <AccessGate route={route}>chat</AccessGate>
    </AppAccess.Provider>
  );
}

it("keeps a direct chat closed through an unavailable billing read and checkout until access lands", async () => {
  const pending = deferred<typeof status>();
  mocks.rpc.mockImplementation(async (method: string) =>
    method === "me" ? { billingEnabled: true } : pending.promise,
  );
  await act(async () => root.render(<ProtectedRoute />));
  expect(container.textContent).toBe("");
  await act(async () => pending.reject(new Error("offline")));
  mocks.rpc.mockResolvedValue({ ...status, access: false, funding: null });
  await act(async () => button("Try again").click());
  expect(mocks.push).toHaveBeenCalledWith("/paywall");
  expect(container.textContent).toBe("");
  await act(async () => {
    mocks.rpc.mockResolvedValue(status);
    await queryClient.refetchQueries({ queryKey: formRead(rpcQuery("billing/status")).queryKey });
  });
  expect(container.textContent).toBe("chat");
  mocks.rpc.mockImplementation(async (method: string) =>
    method === "me" ? { billingEnabled: true } : { ...status, access: false, funding: null },
  );
  mocks.selectedSpace = "other";
  await act(async () => root.render(<ProtectedRoute />));
  expect(container.textContent).toBe("");
});

it.each(["me", "billing/status"])(
  "recovers from a %s timeout without opening chat early",
  async (path) => {
    vi.useFakeTimers();
    try {
      let failed = false;
      mocks.rpc.mockImplementation(async (method: string) => {
        if (method === path && !failed) {
          failed = true;
          throw Object.assign(new Error("Request timed out"), { name: "TimeoutError" });
        }
        return method === "me" ? { billingEnabled: true } : status;
      });
      await act(async () => root.render(<ProtectedRoute />));
      expect(container.textContent).toBe("");
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(sent(path)).toHaveLength(2);
      expect(container.textContent).toBe("chat");
    } finally {
      vi.useRealTimers();
    }
  },
);

it("keeps verified chat visible during a failed session refresh but honors a rejection", async () => {
  const verified = async (method: string) => (method === "me" ? { billingEnabled: true } : status);
  mocks.rpc.mockImplementation(verified);
  await act(async () => root.render(<ProtectedRoute />));
  const queryKey = [...rpcQuery("me").queryKey, "access"];
  mocks.rpc.mockRejectedValue(new TypeError("Network request failed"));
  await act(async () => queryClient.refetchQueries({ queryKey }));
  expect(container.textContent).toBe("chat");
  mocks.rpc.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
  await act(async () => queryClient.refetchQueries({ queryKey }));
  expect(button("Try again")).toBeTruthy();
  mocks.rpc.mockRejectedValue(new TypeError("Network request failed"));
  await act(async () => button("Try again").click());
  await act(async () => {
    await vi.waitFor(() => expect(queryClient.isFetching({ queryKey })).toBe(0));
  });
  expect(button("Try again")).toBeTruthy();
  mocks.rpc.mockImplementation(verified);
  await act(async () => button("Try again").click());
  expect(container.textContent).toBe("chat");
});

it("offers Sign in instead of Try again when the access check hits an expired session", async () => {
  mocks.rpc.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
  await act(async () => root.render(<ProtectedRoute />));
  expect(container.textContent).toContain("Your session expired");
  expect(container.textContent).not.toContain("Try again");
  await act(async () => button("Sign in")!.click());
  expect(mocks.replace).toHaveBeenCalledWith({ pathname: "/sign-in", params: { mode: "in" } });
});

it("offers to change an unreachable custom server but not the default one", async () => {
  vi.useFakeTimers();
  try {
    mocks.rpc.mockRejectedValue(new TypeError("Network request failed"));
    await act(async () => root.render(<ProtectedRoute />));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await act(async () => button("Change server").click());
    expect(mocks.push).toHaveBeenCalledWith("/server");

    mocks.apiBase = defaultApiBase();
    await act(async () => root.render(<ProtectedRoute />));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(button("Try again")).toBeTruthy();
    expect(container.textContent).not.toContain("Change server");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the error on screen while it tries again", async () => {
  vi.useFakeTimers();
  try {
    mocks.rpc.mockRejectedValue(new TypeError("Network request failed"));
    await act(async () => root.render(<ProtectedRoute />));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    const pending = deferred<{ billingEnabled: boolean }>();
    mocks.rpc.mockReturnValue(pending.promise);
    await act(async () => button("Try again").click());
    expect(container.textContent).toContain("Could not reach the server");
    expect(container.textContent).toContain("Reconnecting…");
    expect(button("Try again").disabled).toBe(true);

    await act(async () => pending.resolve({ billingEnabled: false }));
    expect(container.textContent).toBe("chat");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the billing error on screen while it tries again", async () => {
  vi.useFakeTimers();
  try {
    mocks.rpc.mockImplementation(async (method: string) => {
      if (method === "me") return { billingEnabled: true };
      throw new TypeError("Network request failed");
    });
    await act(async () => root.render(<ProtectedRoute />));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    const pending = deferred<typeof status>();
    mocks.rpc.mockReturnValue(pending.promise);
    await act(async () => button("Try again").click());
    expect(container.textContent).toContain("Could not reach the server");
    expect(button("Try again").disabled).toBe(true);

    await act(async () => pending.resolve(status));
    expect(container.textContent).toBe("chat");
  } finally {
    vi.useRealTimers();
  }
});

it("opens self-hosted chats without requesting billing", async () => {
  mocks.rpc.mockResolvedValue({ billingEnabled: false });
  await act(async () => root.render(<ProtectedRoute />));
  expect(container.textContent).toBe("chat");
  expect(sent("billing/status")).toHaveLength(0);
});

it("opens chats after sign-in even when access was checked before the token was saved", async () => {
  const change = (session: typeof mocks.session, token: string) =>
    act(async () => {
      mocks.session = session;
      mocks.snapshot.mockResolvedValue({ ok: true, value: token });
      for (const listener of mocks.sessionChanged) listener();
    });
  mocks.rpc.mockResolvedValue({ billingEnabled: false });
  mocks.returning.mockResolvedValue(true);
  mocks.snapshot.mockResolvedValue({ ok: true, value: "" });
  await act(async () => root.render(<ProtectedRoute route="sign-in" />));
  // Signing in changes the session first, and it reads as signed out until its token is saved.
  await change({ generation: 2, ready: 1 }, "");
  await change({ generation: 2, ready: 2 }, "test");
  await act(async () => root.render(<ProtectedRoute route="thread" />));
  expect(mocks.replace).not.toHaveBeenCalled();
});

it("lets Android Google Play trial owners end their trial early with the localized Play price", async () => {
  mocks.platform.OS = "android";
  mocks.endTrialOffer = {
    productId: "own_key",
    offerToken: "now-m",
    price: "$20.00",
    trial: false,
  };
  const activeNext = { ...status, state: "active", storeManaged: true, byokPriceCents: 2000 };
  mocks.endStoreTrial.mockResolvedValue(activeNext);
  mocks.rpc.mockResolvedValue({
    ...status,
    state: "trialing",
    funding: "byok",
    storeManaged: true,
    byokInterval: "month",
    byokPriceCents: 1500,
    computerHoursLeft: 10,
  });
  await render();
  expect(button("Start plan now")).toBeTruthy();
  await act(async () => button("Start plan now").click());
  const [, message, actions] = mocks.alert.mock.calls[0]!;
  expect(message).toContain("$20.00");
  await act(async () => actions[1].onPress());
  expect(mocks.endStoreTrial).toHaveBeenCalledWith(mocks.endTrialOffer, expect.any(Function));
  expect(sent("billing/endTrial")).toHaveLength(0);
});

it("keeps Start plan now hidden for iOS App Store trials", async () => {
  mocks.platform.OS = "ios";
  mocks.endTrialOffer = {
    productId: "own_key",
    offerToken: "now-m",
    price: "$20.00",
    trial: false,
  };
  mocks.rpc.mockResolvedValue({
    ...status,
    state: "trialing",
    funding: "byok",
    storeManaged: true,
    byokInterval: "month",
    byokPriceCents: 1500,
    computerHoursLeft: 10,
  });
  await render();
  expect(() => button("Start plan now")).toThrow();
});

it.each([true, false])(
  "redirects a signed-out index without relying on the inbox sidebar (returning %s)",
  async (returning) => {
    mocks.snapshot.mockResolvedValueOnce({ ok: true, value: "" });
    mocks.returning.mockResolvedValueOnce(returning);
    await act(async () => root.render(<ProtectedRoute route="index" />));
    expect(container.textContent).toBe("");
    expect(mocks.replace).toHaveBeenCalledWith(
      returning ? { pathname: "/sign-in", params: { mode: "in" } } : "/sign-in",
    );
    expect(mocks.rpc).not.toHaveBeenCalled();
  },
);
