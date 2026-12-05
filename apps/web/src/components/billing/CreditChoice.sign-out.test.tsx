// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { flush } from "@rakazo/core/test-async";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../lib/query/rpc", () => ({
  rpc: { billing: {} },
  rpcForSpace: () => ({ billing: {} }),
  createSpaceRpc: () => ({ billing: {} }),
  selectedSpaceId: () => null,
  clearSpaceSelection: () => undefined,
}));
vi.mock("../account/AccountMenu", () => ({
  AccountMenu: () => <div data-testid="account-menu" />,
}));
vi.mock("@lingui/react/macro", () => {
  const t = (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.flatMap((part, index) => [part, values[index] ?? ""]).join("");
  return {
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children?: ReactNode }) => children,
  };
});
const toast = vi.hoisted(() => ({ error: vi.fn() }));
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
    toast,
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

import { LOG_OUT_FAILED_KEY, syncLogOutFailure } from "../../lib/auth/sign-out";
import { CreditChoice } from "./CreditChoice";

i18n.activate("en");

i18n.activate("en");

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

it("reports a failed log out from the plan choice as a log-out failure", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // The reload after a failed log out found the user still signed in.
  sessionStorage.setItem(LOG_OUT_FAILED_KEY, "1");
  syncLogOutFailure(true);

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <CreditChoice
        status={
          {
            canManage: true,
            creditPurchasesEnabled: true,
            byokPriceCents: 1000,
            trialAvailable: false,
            trialDays: 7,
          } as never
        }
        client={{} as never}
      />,
    );
    await flush();
  });

  expect(toast.error).toHaveBeenCalledWith("Could not log out. Try again.");
  act(() => root.unmount());
  container.remove();
});
