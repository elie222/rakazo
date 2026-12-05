// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import type { BillingStatus } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { toast } from "@rakazo/ui-web";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const billing = vi.hoisted(() => ({
  checkout: vi.fn(),
  portal: vi.fn(),
  selectFunding: vi.fn(),
  purchaseCredits: vi.fn(),
}));
const accountMenuDisabled: Array<boolean> = vi.hoisted(() => []);

vi.mock("../../lib/query/rpc", () => ({
  rpc: { billing },
  rpcForSpace: () => ({ billing }),
  createSpaceRpc: () => ({ billing }),
  selectedSpaceId: () => null,
  clearSpaceSelection: () => undefined,
}));
vi.mock("../account/AccountMenu", () => ({
  AccountMenu: ({ disabled }: { disabled?: boolean }) => {
    accountMenuDisabled.push(Boolean(disabled));
    return <div data-testid="account-menu" />;
  },
}));
vi.mock("@lingui/react/macro", () => {
  const t = (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.flatMap((part, index) => [part, values[index] ?? ""]).join("");
  return {
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children?: ReactNode }) => children,
  };
});
vi.mock("@rakazo/ui-web", () => {
  const Button = ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  );
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    toast: { error: vi.fn() },
    SectionHeading: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Button,
    Skeleton: (props: ComponentProps<"div">) => <div {...props} />,
    Card: Container,
    CardContent: Container,
    CardFooter: Container,
    CardHeader: Container,
    AlertDialog: Container,
    AlertDialogAction: Button,
    AlertDialogCancel: Button,
    AlertDialogContent: Container,
    AlertDialogDescription: Container,
    AlertDialogFooter: Container,
    AlertDialogHeader: Container,
    AlertDialogTitle: Container,
    Dialog: Container,
    DialogContent: Container,
    DialogDescription: Container,
    DialogHeader: Container,
    DialogTitle: Container,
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

import { CreditChoice } from "./CreditChoice";

i18n.activate("en");

i18n.activate("en");

const status = {
  canManage: true,
  creditPurchasesEnabled: true,
  byokPriceCents: 1000,
  byokFreeUntil: "2030-01-15T12:00:00.000Z",
  trialAvailable: false,
  trialDays: 7,
};

const assign = vi.fn();

function buttonByLabel(container: HTMLElement, label: string) {
  const found = container.querySelector(`button[aria-label="${label}"]`);
  expect(found, `button ${label}`).toBeDefined();
  return found as HTMLButtonElement;
}

async function renderChoice(choice: object = status) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<CreditChoice status={choice as never} client={{ billing } as never} />);
    await flush();
  });
  return { container, root };
}

async function settle(action: () => void) {
  await act(async () => {
    action();
    await flush();
  });
}

beforeEach(() => {
  vi.stubGlobal("location", { assign });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  accountMenuDisabled.length = 0;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

it.each([
  {
    name: "own key",
    label: "Subscribe with your own AI",
    open: () => billing.checkout.mockResolvedValue({ url: "https://checkout.example/plan" }),
    url: "https://checkout.example/plan",
  },
  {
    name: "credits",
    label: "Subscribe to credits",
    open: () =>
      billing.purchaseCredits.mockResolvedValue({ url: "https://checkout.example/credits" }),
    url: "https://checkout.example/credits",
  },
])(
  "re-enables the $name choice after the payment page opens outside",
  async ({ label, open, url }) => {
    open();
    const { container, root } = await renderChoice();
    const choice = buttonByLabel(container, label);
    expect(choice.disabled).toBe(false);

    // The desktop shell cancels the navigation and opens the system browser, so the
    // page stays exactly as it was.
    await settle(() => choice.click());

    expect(assign).toHaveBeenCalledWith(url);
    expect(buttonByLabel(container, label).disabled).toBe(false);
    expect(buttonByLabel(container, "Subscribe to credits").disabled).toBe(false);
    expect(buttonByLabel(container, "Subscribe with your own AI").disabled).toBe(false);
    expect(accountMenuDisabled.at(-1)).toBe(false);
    act(() => root.unmount());
    container.remove();
  },
);

function manageBillingButton(container: HTMLElement) {
  return Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Manage billing",
  );
}

const portalStatus = { ...status, hasCustomer: true, state: "canceled" };

it.each(["canceled", "past_due", "incomplete"])(
  "opens the billing portal for an owner with a customer in state %s",
  async (state) => {
    const url = "https://billing.example/portal";
    billing.portal.mockResolvedValue({ url });
    const { container, root } = await renderChoice({ ...portalStatus, state });
    const manage = manageBillingButton(container);
    expect(manage).toBeDefined();

    await settle(() => manage?.click());

    expect(billing.portal).toHaveBeenCalledOnce();
    expect(assign).toHaveBeenCalledWith(url);
    act(() => root.unmount());
    container.remove();
  },
);

it.each<Partial<BillingStatus>>([
  { canManage: false },
  { hasCustomer: false },
  { state: "none" },
  { state: "trialing" },
  { state: "active" },
])("hides Manage billing with %o", async (overrides) => {
  const { container, root } = await renderChoice({ ...portalStatus, ...overrides });

  expect(manageBillingButton(container)).toBeUndefined();

  act(() => root.unmount());
  container.remove();
});

it("disables billing actions while opening the portal and re-enables them on failure", async () => {
  const portal = deferred<{ url: string }>();
  billing.portal.mockReturnValue(portal.promise);
  const { container, root } = await renderChoice(portalStatus);
  const manage = manageBillingButton(container);

  await settle(() => manage?.click());
  expect(manage?.disabled).toBe(true);
  expect(buttonByLabel(container, "Subscribe to credits").disabled).toBe(true);
  expect(buttonByLabel(container, "Subscribe with your own AI").disabled).toBe(true);

  await settle(() => portal.reject(new Error("Portal unavailable")));
  expect(toast.error).toHaveBeenCalledWith("Could not open billing");
  expect(assign).not.toHaveBeenCalled();
  expect(manage?.disabled).toBe(false);
  expect(buttonByLabel(container, "Subscribe to credits").disabled).toBe(false);
  expect(buttonByLabel(container, "Subscribe with your own AI").disabled).toBe(false);

  act(() => root.unmount());
  container.remove();
});
