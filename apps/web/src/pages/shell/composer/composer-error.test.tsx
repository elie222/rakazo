// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import type { BillingStatus } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { ComposerError } from "./composer-error";

const billing = vi.hoisted(() => ({ status: null as BillingStatus | null }));
vi.mock("../../../components/billing/SubscriptionGate", () => ({
  useBilling: () => ({ status: billing.status, showPlans: () => {} }),
}));

beforeEach(() => {
  billing.status = null;
  i18n.load("en", {});
  i18n.activate("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
});

/** The failure card a reply shows when the server refused it for want of computer time. */
async function renderRunError(onOpenBilling: () => void) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <ComposerError
        sendError={null}
        runError="No computer hours left."
        runErrorId={null}
        onRunErrorPresented={vi.fn()}
        onOpenModels={vi.fn()}
        onOpenConnections={vi.fn()}
        onOpenBilling={onOpenBilling}
        onDismissError={vi.fn()}
        textareaRef={{ current: null }}
      />,
    ),
  );
  const error = host.querySelector('[data-testid="composer-error"]');
  const action = error?.querySelector<HTMLButtonElement>('[data-testid="composer-error-action"]');
  return {
    text: error?.textContent ?? "",
    action: action?.textContent ?? null,
    clickAction: () => act(() => action?.click()),
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    },
  };
}

it.each([
  [
    { state: "active", funding: "credits", balanceUsd: 0 } as Partial<BillingStatus>,
    "You're out of Rakazo credits, which pay for computer time.",
    "Add credits",
  ],
  [
    {
      state: "active",
      planUsage: {
        usedPercent: 100,
        resetsAt: "2030-01-01T00:00:00.000Z",
        extraCredits: 0,
        extraUsd: 0,
      },
    } as Partial<BillingStatus>,
    "You're out of this month's included usage, which pays for computer time.",
    "Manage billing",
  ],
])(
  "names the credits that pay for computer time when they ran out elsewhere: %s",
  async (spent, summary, label) => {
    billing.status = { canManage: true, creditPurchasesEnabled: true, ...spent } as BillingStatus;
    const onOpenBilling = vi.fn();
    const card = await renderRunError(onOpenBilling);
    try {
      expect(card.text).toContain(summary);
      expect(card.text).not.toContain("This month's computer hours are used up.");
      expect(card.action).toBe(label);
      card.clickAction();
      expect(onOpenBilling).toHaveBeenCalledOnce();
    } finally {
      await card.unmount();
    }
  },
);

it("keeps the plan's own hours when its computer limit is what ran out", async () => {
  billing.status = {
    state: "active",
    canManage: true,
    creditPurchasesEnabled: true,
    usedUpKinds: [{ kind: "computer", resetsAt: "2030-01-01T00:00:00.000Z" }],
  } as BillingStatus;
  const card = await renderRunError(vi.fn());
  try {
    expect(card.text).toContain("This month's computer hours are used up.");
  } finally {
    await card.unmount();
  }
});

it.each([
  ["oauth", "Sign in again"],
  ["api_key", "Replace key"],
] as const)(
  "uses %s connection recovery label and opens that connection directly",
  async (authKind, expectedLabel) => {
    const onOpenConnection = vi.fn();
    const onOpenConnections = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <ComposerError
            sendError={null}
            runError='401: {"message":"Your authentication token has expired. Please try refreshing it."}'
            runErrorId="run-1"
            modelConnection={{ authKind, onOpen: onOpenConnection }}
            onRunErrorPresented={vi.fn()}
            onOpenModels={vi.fn()}
            onOpenConnections={onOpenConnections}
            onOpenBilling={vi.fn()}
            onDismissError={vi.fn()}
            textareaRef={{ current: null }}
          />,
        ),
      );
      const action = host.querySelector<HTMLButtonElement>('[data-testid="composer-error-action"]');
      expect(action?.textContent).toBe(expectedLabel);
      act(() => action?.click());
      expect(onOpenConnection).toHaveBeenCalledOnce();
      expect(onOpenConnections).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);
