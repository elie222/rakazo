// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { ReactNode } from "react";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RecentsView } from "../../../lib/preferences/recents-view";
import { RecentsDialog } from "./recents-dialog";

vi.mock("@lingui/react/macro", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lingui/react/macro")>()),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  i18n.load("en", {});
  i18n.activate("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Recents({ first }: { first: RecentsView }) {
  const [view, setView] = useState(first);
  return (
    <I18nProvider i18n={i18n}>
      <RecentsDialog
        chats={[]}
        activity={[]}
        view={view}
        onViewChange={setView}
        onOpenChat={() => undefined}
        onClose={() => undefined}
      />
    </I18nProvider>
  );
}

function render(view: RecentsView) {
  act(() => root.render(<Recents first={view} />));
}

function clickButton(name: string) {
  const button = [...document.querySelectorAll("button")].find(
    (element) => element.textContent === name || element.getAttribute("aria-label") === name,
  );
  if (!button) throw new Error(`No ${name} button`);
  act(() => button.click());
}

function period() {
  return document.querySelector("[data-testid='recents-period']")?.textContent;
}

function dayCell(day: string) {
  const cell = document.querySelector<HTMLButtonElement>(`button[data-day="${day}"]`);
  if (!cell) throw new Error(`No cell for ${day}`);
  return cell;
}

it("lets the new day be picked once an open Recents passes midnight", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 23, 59, 30));
  render("month");
  expect(dayCell("2026-12-08").disabled).toBe(true);

  act(() => vi.advanceTimersByTime(60_000));

  expect(dayCell("2026-12-08").disabled).toBe(false);
});

it("moves the pick to the new day when today was picked at midnight", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 23, 59, 30));
  render("month");
  expect(dayCell("2026-12-07").getAttribute("aria-pressed")).toBe("true");

  act(() => vi.advanceTimersByTime(60_000));

  expect(dayCell("2026-12-07").getAttribute("aria-pressed")).toBe("false");
  expect(dayCell("2026-12-08").getAttribute("aria-pressed")).toBe("true");
});

it("says there are no chats when the list is empty", () => {
  render("list");
  expect(document.body.textContent).toContain("No chats");
});

it("names the year of the week it shows", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  render("week");
  expect(period()).toContain("2026");
});

it("keeps the past month on screen when switching to Week", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  render("month");
  clickButton("Previous month");
  expect(period()).toBe("November 2026");

  clickButton("Week");

  expect(period()).toContain("Nov");
});
