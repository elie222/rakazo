// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { ORPCError } from "@orpc/client";
import type { BillingStatus } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { toast } from "@rakazo/ui-web";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const billing = vi.hoisted(() => ({
  checkout: vi.fn(),
  refresh: vi.fn(),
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
  const found =
    container.querySelector(`button[aria-label="${label}"]`) ??
    Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === label,
    );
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

it("re-enables the plan choice after the payment page opens outside", async () => {
  billing.checkout.mockResolvedValue({ url: "https://checkout.example/plan" });
  const { container, root } = await renderChoice();
  const choice = buttonByLabel(container, "Subscribe");
  expect(choice.disabled).toBe(false);

  // The desktop shell cancels the navigation and opens the system browser, so the
  // page stays exactly as it was.
  await settle(() => choice.click());

  expect(assign).toHaveBeenCalledWith("https://checkout.example/plan");
  expect(buttonByLabel(container, "Subscribe").disabled).toBe(false);
  expect(accountMenuDisabled.at(-1)).toBe(false);
  act(() => root.unmount());
  container.remove();
});

it("renders side-by-side tier cards when paywallLayout is cards", async () => {
  billing.selectFunding.mockResolvedValue({ url: "https://checkout.example/pro" });
  const { container, root } = await renderChoice({
    ...status,
    byokFreeUntil: null,
    paywallLayout: "cards",
    byokTiers: [
      {
        tier: "standard",
        name: "Standard",
        monthlyPriceCents: 2000,
        annualPriceCents: 20000,
        computerSize: "standard",
        computerHours: 15,
        aiUsageMultiple: 1,
      },
      {
        tier: "pro",
        name: "Pro",
        monthlyPriceCents: 5000,
        annualPriceCents: 50000,
        computerSize: "large",
        computerHours: 40,
        aiUsageMultiple: 3,
      },
    ],
  });
  const proButton = buttonByLabel(container, "Choose Pro");
  await settle(() => proButton.click());
  expect(billing.selectFunding).toHaveBeenCalledWith(
    expect.objectContaining({ funding: "byok", tier: "pro", interval: "year" }),
  );
  expect(assign).toHaveBeenCalledWith("https://checkout.example/pro");
  act(() => root.unmount());
  container.remove();
});

it.each([true, false])(
  "checks access before leaving a conflicting checkout (access %s)",
  async (access) => {
    billing.selectFunding.mockRejectedValueOnce(new ORPCError("CONFLICT"));
    billing.refresh.mockResolvedValueOnce({ access });
    const { container, root } = await renderChoice({ ...status, byokFreeUntil: null });
    await settle(() => buttonByLabel(container, "Subscribe").click());
    if (access) expect(assign).toHaveBeenCalledWith("/onboarding");
    else {
      expect(assign).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledOnce();
    }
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

it("opens the billing portal for an owner of a canceled plan", async () => {
  const url = "https://billing.example/portal";
  billing.portal.mockResolvedValue({ url });
  const { container, root } = await renderChoice(portalStatus);

  await settle(() => manageBillingButton(container)?.click());

  expect(billing.portal).toHaveBeenCalledOnce();
  expect(assign).toHaveBeenCalledWith(url);
  act(() => root.unmount());
  container.remove();
});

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
  expect(buttonByLabel(container, "Subscribe").disabled).toBe(true);

  await settle(() => portal.reject(new Error("Portal unavailable")));
  expect(toast.error).toHaveBeenCalledWith("Could not open billing");
  expect(assign).not.toHaveBeenCalled();
  expect(manage?.disabled).toBe(false);
  expect(buttonByLabel(container, "Subscribe").disabled).toBe(false);

  act(() => root.unmount());
  container.remove();
});
