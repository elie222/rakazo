// @vitest-environment ctrl-dom

import { deferred, flush } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ me: vi.fn(), status: vi.fn(), refresh: vi.fn() }));
const space = vi.hoisted(() => ({ selected: null as string | null, reads: [] as unknown[] }));
const bootstrapMock = vi.hoisted(() => ({
  peekInitialBootstrap: vi.fn<() => Promise<{ me: Record<string, unknown> }> | undefined>(
    () => undefined,
  ),
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: { me: api.me, billing: { status: api.status } },
  createSpaceRpc: (spaceId: string | null) => ({
    spaceId,
    me: api.me,
    billing: {
      refresh: api.refresh,
      status: (...args: unknown[]) => {
        space.reads.push(spaceId);
        return api.status(...args);
      },
    },
  }),
  selectedSpaceId: () => space.selected,
  SPACE_SELECTED_EVENT: "rakazo:space-selected",
}));
vi.mock("../../lib/bootstrap", () => ({
  peekInitialBootstrap: () => bootstrapMock.peekInitialBootstrap(),
}));
vi.mock("../../pages/auth/Paywall", () => ({
  PaywallPage: ({
    client,
    onDesktopCheckout,
  }: {
    client?: { spaceId?: string | null };
    onDesktopCheckout: (monthlyAmountCents?: number) => void;
  }) => (
    <>
      <button type="button" onClick={() => onDesktopCheckout()}>
        {client?.spaceId ? `paywall ${client.spaceId}` : "paywall"}
      </button>
      <button type="button" aria-label="Credits" onClick={() => onDesktopCheckout(2000)} />
    </>
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Fresh module per test: the capability lookup is cached for the page's lifetime. */
async function renderGate(billing: boolean, initialEntries = ["/"]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        billing,
        passwordAuth: true,
        sso: null,
        passwordReset: false,
        resetUrl: null,
      }),
    ),
  );
  vi.resetModules();
  const { SubscriptionGate } = await import("./SubscriptionGate");
  const { MemoryRouter } = await import("react-router-dom");
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={initialEntries}>
        <SubscriptionGate fallback={<div>loading</div>}>
          <div>app</div>
        </SubscriptionGate>
      </MemoryRouter>,
    );
  });
  await act(async () => {
    await flush();
  });
  return { container, root };
}

afterEach(() => {
  space.selected = null;
  space.reads.length = 0;
  bootstrapMock.peekInitialBootstrap.mockReset().mockReturnValue(undefined);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("opens without waiting on me or billing when the deployment does not bill", async () => {
  const { container, root } = await renderGate(false);
  expect(container.textContent).toBe("app");
  expect(api.me).not.toHaveBeenCalled();
  expect(api.status).not.toHaveBeenCalled();
  act(() => root.unmount());
});

it("skips the billing request for users billing does not apply to", async () => {
  api.me.mockResolvedValue({ billingEnabled: false });
  const { container, root } = await renderGate(true);
  expect(container.textContent).toBe("app");
  expect(api.status).not.toHaveBeenCalled();
  act(() => root.unmount());
});

it("shows the paywall without access and opens once a recheck finds access", async () => {
  api.me.mockResolvedValue({ billingEnabled: true });
  api.status.mockResolvedValue({ access: false });
  const { container, root } = await renderGate(true);
  expect(container.textContent).toBe("paywall");

  api.status.mockResolvedValue({ access: true });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await flush();
  });
  expect(container.textContent).toBe("app");
  act(() => root.unmount());
});

it("syncs the desktop checkout once when focus and visibility return before the webhook", async () => {
  api.me.mockResolvedValue({ billingEnabled: true });
  api.status.mockResolvedValue({ access: false });
  const synced = deferred<{ access: boolean }>();
  api.refresh.mockReturnValueOnce(synced.promise);
  const { container, root } = await renderGate(true);
  await act(async () => {
    container.querySelector("button")!.click();
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    synced.resolve({ access: true });
    await flush();
  });
  expect(api.refresh).toHaveBeenCalledTimes(1);
  expect(container.textContent).toBe("app");
  act(() => root.unmount());
});

it("keeps checking the provider after an early return until checkout grants access", async () => {
  api.me.mockResolvedValue({ billingEnabled: true });
  api.status.mockResolvedValue({ access: false });
  api.refresh.mockResolvedValueOnce({ access: false }).mockResolvedValueOnce({ access: true });
  const { container, root } = await renderGate(true);
  const focus = () =>
    act(async () => {
      window.dispatchEvent(new Event("focus"));
      await flush();
    });
  container.querySelector("button")!.click();
  await focus();
  expect(container.textContent).toBe("paywall");
  await focus();
  expect(container.textContent).toBe("app");

  // Once access is confirmed, ordinary status reads can pick up a later expiry.
  await focus();
  expect(api.refresh).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe("paywall");
  act(() => root.unmount());
});

it.each([
  {
    name: "free access",
    selector: '[role="dialog"] button',
    existing: { access: true, state: "none" },
    purchased: { access: true, state: "trialing" },
  },
  {
    name: "an existing own-key subscription",
    selector: 'button[aria-label="Credits"]',
    existing: { access: true, state: "active", funding: "byok" },
    purchased: { access: true, state: "active", funding: "credits", monthlyAmountCents: 2000 },
  },
  {
    name: "a different monthly credit amount",
    selector: 'button[aria-label="Credits"]',
    existing: { access: true, state: "active", funding: "credits", monthlyAmountCents: 1000 },
    purchased: { access: true, state: "active", funding: "credits", monthlyAmountCents: 2000 },
  },
])(
  "keeps checkout open when returning to $name until the new plan is confirmed",
  async ({ selector, existing, purchased }) => {
    api.me.mockResolvedValue({ billingEnabled: true });
    api.status.mockResolvedValue(existing);
    api.refresh.mockResolvedValueOnce(existing).mockResolvedValueOnce(purchased);
    const { root } = await renderGate(true, ["/?plans"]);
    const focus = () =>
      act(async () => {
        window.dispatchEvent(new Event("focus"));
        await flush();
      });
    document.querySelector<HTMLButtonElement>(selector)!.click();
    await focus();
    expect(document.body.textContent).toContain("paywall");
    await focus();
    expect(document.body.textContent).not.toContain("paywall");
    act(() => root.unmount());
  },
);

it("reloads billing for a newly selected Space", async () => {
  api.me.mockResolvedValue({ billingEnabled: true });
  api.status.mockResolvedValue({ access: false });
  const { container, root } = await renderGate(true);
  expect(container.textContent).toBe("paywall");

  api.status.mockResolvedValue({ access: true });
  await act(async () => {
    window.dispatchEvent(new Event("rakazo:space-selected"));
    await flush();
  });
  expect(container.textContent).toBe("app");
  act(() => root.unmount());
});

it("keeps checking billing after a newly selected Space's read fails", async () => {
  api.me.mockResolvedValue({ billingEnabled: true });
  api.status.mockResolvedValue({ access: false });
  const { container, root } = await renderGate(true);
  expect(container.textContent).toBe("paywall");

  api.status.mockRejectedValueOnce(new Error("offline"));
  await act(async () => {
    window.dispatchEvent(new Event("rakazo:space-selected"));
    await flush();
  });
  expect(container.textContent).toBe("app");

  api.status.mockResolvedValue({ access: false });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await flush();
  });
  expect(container.textContent).toBe("paywall");
  act(() => root.unmount());
});

it("hands the plan choice the client of the space its prices were read for", async () => {
  space.selected = "space-a";
  api.me.mockResolvedValue({ billingEnabled: true });
  api.status.mockResolvedValue({ access: false });
  const { container, root } = await renderGate(true);

  // Another tab selects another organization; this window still shows the first one's prices.
  space.selected = "space-b";
  expect(container.textContent).toBe("paywall space-a");

  // Coming back to this tab rechecks this tab's organization, not the other tab's choice.
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await flush();
  });
  expect(space.reads.at(-1)).toBe("space-a");
  expect(container.textContent).toBe("paywall space-a");

  // Selecting another organization in this tab moves billing with it.
  await act(async () => {
    window.dispatchEvent(new Event("rakazo:space-selected"));
    await flush();
  });
  expect(container.textContent).toBe("paywall space-b");
  act(() => root.unmount());
});

it("keeps the plans dialog over the open app on this tab's organization", async () => {
  space.selected = "space-a";
  api.me.mockResolvedValue({ billingEnabled: true });
  api.status.mockResolvedValue({ access: true });
  const { root } = await renderGate(true, ["/?plans"]);
  expect(document.body.textContent).toContain("paywall space-a");

  // Another tab selects another organization; this tab regains focus.
  space.selected = "space-b";
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await flush();
  });
  expect(space.reads.at(-1)).toBe("space-a");
  expect(document.body.textContent).toContain("paywall space-a");
  expect(document.body.textContent).not.toContain("paywall space-b");
  act(() => root.unmount());
});

it("pins billing to the space the account opened in when nothing is selected yet", async () => {
  // A fresh sign-in: no saved selection, so the server picked space-a for this window.
  space.selected = null;
  api.me.mockResolvedValue({ billingEnabled: true, spaceId: "space-a" });
  api.status.mockResolvedValue({ access: false });
  const { container, root } = await renderGate(true);
  expect(space.reads).toEqual(["space-a"]);
  expect(container.textContent).toBe("paywall space-a");

  // Another tab deletes that organization; a recheck still names it, so the server rejects it
  // instead of answering for another organization.
  api.status.mockRejectedValue(new Error("Space unavailable"));
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await flush();
  });
  expect(space.reads).toEqual(["space-a", "space-a"]);
  expect(container.textContent).toBe("paywall space-a");
  act(() => root.unmount());
});

it("opens immediately for a returning user with a cached open gate and falls back to paywall if access lapsed", async () => {
  window.localStorage.setItem("rakazo:billing-open-user", "user-returning");
  const statusGate = deferred<{ access: boolean }>();
  api.me.mockResolvedValue({ billingEnabled: true, spaceId: "space-a" });
  api.status.mockReturnValue(statusGate.promise);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        billing: true,
        passwordAuth: true,
        sso: null,
        passwordReset: false,
        resetUrl: null,
      }),
    ),
  );
  vi.resetModules();
  const { SubscriptionGate } = await import("./SubscriptionGate");
  const { QueryUserProvider } = await import("../../lib/query/query");
  const { MemoryRouter } = await import("react-router-dom");
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryUserProvider value="user-returning">
        <MemoryRouter>
          <SubscriptionGate fallback={<div>loading</div>}>
            <div>app</div>
          </SubscriptionGate>
        </MemoryRouter>
      </QueryUserProvider>,
    );
  });
  // Paints immediately while billing.status is still pending.
  expect(container.textContent).toBe("app");

  // If the background recheck finds access lapsed, switches to paywall and clears the hint.
  statusGate.resolve({ access: false });
  await act(async () => {
    await flush();
  });
  expect(container.textContent).toBe("paywall space-a");
  expect(window.localStorage.getItem("rakazo:billing-open-user")).toBeNull();
  act(() => root.unmount());
});

it("follows a Space switch that happens while a returning user's initial billing check is pending", async () => {
  window.localStorage.setItem("rakazo:billing-open-user", "user-returning");
  space.selected = "space-a";
  const spaceAStatus = deferred<{ access: boolean }>();
  const spaceBStatus = deferred<{ access: boolean }>();
  api.me.mockResolvedValue({ billingEnabled: true, spaceId: "space-a" });
  api.status.mockReturnValueOnce(spaceAStatus.promise).mockReturnValueOnce(spaceBStatus.promise);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        billing: true,
        passwordAuth: true,
        sso: null,
        passwordReset: false,
        resetUrl: null,
      }),
    ),
  );
  vi.resetModules();
  const { SubscriptionGate } = await import("./SubscriptionGate");
  const { QueryUserProvider } = await import("../../lib/query/query");
  const { MemoryRouter } = await import("react-router-dom");
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryUserProvider value="user-returning">
        <MemoryRouter>
          <SubscriptionGate fallback={<div>loading</div>}>
            <div>app</div>
          </SubscriptionGate>
        </MemoryRouter>
      </QueryUserProvider>,
    );
    await flush();
  });
  expect(space.reads).toEqual(["space-a"]);
  expect(container.textContent).toBe("app");

  // User switches to Space B before Space A's billing.status resolves.
  space.selected = "space-b";
  await act(async () => {
    window.dispatchEvent(new Event("rakazo:space-selected"));
    spaceAStatus.resolve({ access: false });
    await flush();
  });
  // Space A's paywall must not block Space B; billing reloads for Space B instead.
  expect(space.reads).toEqual(["space-a", "space-b"]);
  expect(container.textContent).toBe("app");

  spaceBStatus.resolve({ access: true });
  await act(async () => {
    await flush();
  });
  expect(container.textContent).toBe("app");

  // Subsequent focus rechecks follow Space B, not Space A.
  api.status.mockResolvedValueOnce({ access: true });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await flush();
  });
  expect(space.reads).toEqual(["space-a", "space-b", "space-b"]);
  act(() => root.unmount());
});

it("overlaps primed bootstrap with capabilities even if a child consumes it first", async () => {
  window.localStorage.setItem("rakazo:billing-open-user", "user-returning");
  const capabilitiesGate = deferred<Response>();
  const primed = deferred<{ me: Record<string, unknown> }>();
  bootstrapMock.peekInitialBootstrap.mockReturnValue(primed.promise);
  api.status.mockResolvedValue({ access: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => capabilitiesGate.promise),
  );
  vi.resetModules();
  const { SubscriptionGate } = await import("./SubscriptionGate");
  const { QueryUserProvider } = await import("../../lib/query/query");
  const { MemoryRouter } = await import("react-router-dom");
  const container = document.createElement("div");
  const root = createRoot(container);
  function ShellChild() {
    // Simulates Shell calling takeInitialBootstrap() before SubscriptionGate's effect runs.
    bootstrapMock.peekInitialBootstrap.mockReturnValue(undefined);
    return <div>app</div>;
  }
  await act(async () => {
    root.render(
      <QueryUserProvider value="user-returning">
        <MemoryRouter>
          <SubscriptionGate fallback={<div>loading</div>}>
            <ShellChild />
          </SubscriptionGate>
        </MemoryRouter>
      </QueryUserProvider>,
    );
  });
  capabilitiesGate.resolve(
    Response.json({
      billing: true,
      passwordAuth: true,
      sso: null,
      passwordReset: false,
      resetUrl: null,
    }),
  );
  primed.resolve({ me: { billingEnabled: true, spaceId: "space-a" } });
  await act(async () => {
    await flush();
  });
  expect(api.me).not.toHaveBeenCalled();
  expect(space.reads).toEqual(["space-a"]);
  act(() => root.unmount());
});

it("does not fall back to rpc.me when billing is disabled and a primed bootstrap rejects", async () => {
  const primed = deferred<{ me: Record<string, unknown> }>();
  bootstrapMock.peekInitialBootstrap.mockReturnValue(primed.promise);
  primed.reject(new Error("unauthenticated"));
  const { container, root } = await renderGate(false);
  expect(container.textContent).toBe("app");
  expect(api.me).not.toHaveBeenCalled();
  expect(api.status).not.toHaveBeenCalled();
  act(() => root.unmount());
});
