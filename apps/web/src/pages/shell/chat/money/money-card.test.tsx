// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import type { MoneyBlock } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MoneyCard } from "./money-card";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  i18n.loadAndActivate({ locale: "en", messages: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (element) => (element.getAttribute("aria-label") ?? element.textContent) === name,
  );
const month = (from: string, to: string, amount: number) => ({
  from,
  to,
  categories: [{ name: "Rent", icon: "home" as const, amount }],
});
const show = (card: MoneyBlock["card"]) => {
  act(() => root.render(<MoneyCard block={{ kind: "money", currency: "USD", card }} />));
  act(() => button("Show more")!.click());
  return document.querySelector('[role="dialog"]')!;
};

it("moves between the months sent and stops at both ends", () => {
  const dialog = show({
    type: "spending",
    periods: [month("2026-11-01", "2026-11-30", 1100), month("2026-10-01", "2026-10-31", 1000)],
  });
  expect(dialog.textContent).toContain("+10% from Oct");
  expect(button("Later spending")!.ariaDisabled).toBe("true");
  act(() => button("Earlier spending")!.click());
  expect(dialog.textContent).toContain("$1,000.00");
  expect(button("Earlier spending")!.ariaDisabled).toBe("true");
  expect(button("Later spending")!.ariaDisabled).toBe("false");
  // The card in the chat stays on the newest month.
  expect(container.textContent).toContain("$1,100.00");
});

it("has no arrows for a single month", () => {
  show({ type: "spending", periods: [month("2026-11-01", "2026-11-30", 1100)] });
  expect(button("Earlier spending")).toBeUndefined();
  expect(button("Later spending")).toBeUndefined();
});

it("shows every account behind Show more", () => {
  const accounts = Array.from({ length: 7 }, (_, index) => ({
    name: `Account ${index}`,
    amount: 1,
  }));
  const dialog = show({ type: "balances", accounts });
  expect(container.textContent).not.toContain("Account 6");
  expect(dialog.textContent).toContain("Account 6");
});
