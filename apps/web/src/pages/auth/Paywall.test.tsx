// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import { flush } from "@rakazo/core/test-async";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const selected = vi.hoisted(() => ({
  checkout: vi.fn(),
  portal: vi.fn(),
  selectFunding: vi.fn(),
  purchaseCredits: vi.fn(),
}));

// The global client follows the space another tab selected last.
vi.mock("../../lib/query/rpc", () => ({
  rpc: { billing: selected },
  clearSpaceSelection: () => undefined,
}));
vi.mock("../../components/account/AccountMenu", () => ({ AccountMenu: () => null }));
vi.mock("./Auth", () => ({
  submitClass: "",
  AuthFrame: ({
    children,
    onSubmit,
  }: {
    children?: ReactNode;
    onSubmit: (event: { preventDefault: () => void }) => void;
  }) => <form onSubmit={(event) => onSubmit(event)}>{children}</form>,
}));
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const { useCopyText } = await importOriginal<typeof import("@rakazo/ui-web")>();
  const Button = ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  );
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button,
    useCopyText,
    toast: { error: vi.fn() },
    SectionHeading: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Card: Container,
    CardContent: Container,
    CardFooter: Container,
    CardHeader: Container,
    Select: Container,
    SelectContent: Container,
    SelectGroup: Container,
    SelectItem: Container,
    SelectTrigger: Container,
    SelectValue: Container,
    ToggleGroup: Container,
    ToggleGroupItem: Button,
  };
});

import type { RpcClient } from "../../lib/query/rpc";
import { PaywallPage } from "./Paywall";

i18n.activate("en");

const pinned = {
  checkout: vi.fn(async () => ({ url: "https://checkout.example/plan" })),
  portal: vi.fn(async () => ({ url: "https://portal.example/" })),
  selectFunding: vi.fn(async () => ({ url: "https://checkout.example/funding" })),
  purchaseCredits: vi.fn(async () => ({ url: "https://checkout.example/credits" })),
};
// The client of the space whose status (and prices) the page shows.
const desktopCheckout = vi.fn(async () => ({ ok: true }));
const client = { billing: pinned, analytics: { desktopCheckout } } as unknown as RpcClient;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  vi.stubGlobal("location", { assign: vi.fn() });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

async function renderPaywall(status: Record<string, unknown>) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<PaywallPage status={status as never} client={client} />);
  });
  return {
    container,
    click: async (selector: string) => {
      await act(async () => {
        (container.querySelector(selector) as HTMLElement).click();
        await flush();
      });
    },
    clickText: async (text: string) => {
      await act(async () => {
        const button = Array.from(container.querySelectorAll("button")).find(
          (candidate) => candidate.textContent?.trim() === text,
        );
        (button as HTMLElement).click();
        await flush();
      });
    },
    cleanup: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it.each([
  {
    name: "unified plan",
    label: "Subscribe",
    status: { byokFreeUntil: null },
    call: pinned.selectFunding,
  },
  {
    name: "unified plan with a free period",
    label: "Subscribe",
    status: { byokFreeUntil: "2030-01-15T12:00:00.000Z" },
    call: pinned.checkout,
  },
])("sends the $name choice to the space whose prices it shows", async (variant) => {
  vi.stubGlobal("rakazoDesktop", {});
  const page = await renderPaywall({
    funding: null,
    canManage: true,
    creditPurchasesEnabled: true,
    byokPriceCents: 1000,
    trialAvailable: false,
    trialDays: 7,
    ...variant.status,
  });
  await page.clickText(variant.label);
  expect(variant.call).toHaveBeenCalledWith(expect.objectContaining({ client: "desktop" }));
  expect(variant.call).toHaveBeenCalledTimes(1);
  expect(Object.values(selected).every((call) => call.mock.calls.length === 0)).toBe(true);
  page.cleanup();
});

it("reopens and copies the same checkout after a failed browser launch", async () => {
  const openCheckout = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const writeText = vi.fn(async () => true);
  vi.stubGlobal("rakazoDesktop", { openCheckout, clipboard: { writeText } });
  const page = await renderPaywall({
    canManage: true,
    trialAvailable: true,
    trialDays: 7,
    state: "none",
  });
  await page.click('button[type="submit"]');
  await page.click('button[type="submit"]');
  await page.click('button[type="button"]');
  const url = "https://checkout.example/plan";
  expect(pinned.checkout).toHaveBeenCalledOnce();
  expect(openCheckout.mock.calls).toEqual([[url], [url]]);
  expect(writeText).toHaveBeenCalledWith(url);
  expect(desktopCheckout.mock.calls).toEqual(
    ["created", "failed", "reopened", "copied"].map((step) => [{ step }]),
  );
  page.cleanup();
});

it.each([
  { name: "checkout", state: "canceled", hasCustomer: false, call: pinned.checkout },
  { name: "portal", state: "unpaid", hasCustomer: true, call: pinned.portal },
  // A failed charge offers the portal instead of a second plan, on the plan choice too.
  { name: "portal", state: "past_due", hasCustomer: true, funding: "byok", call: pinned.portal },
])("sends the required paywall's $name to the space whose status it shows", async (variant) => {
  const page = await renderPaywall({
    ...("funding" in variant ? { funding: variant.funding } : {}),
    canManage: true,
    hasCustomer: variant.hasCustomer,
    state: variant.state,
    trialAvailable: false,
    trialDays: 7,
  });
  await page.click(variant.name === "checkout" ? 'button[type="submit"]' : 'button[type="button"]');
  expect(variant.call).toHaveBeenCalledTimes(1);
  expect(Object.values(selected).every((call) => call.mock.calls.length === 0)).toBe(true);
  page.cleanup();
});
