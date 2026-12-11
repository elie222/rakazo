// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RecentsView } from "../../../lib/preferences/recents-view";
import type { RecentsChat } from "./recents-data";
import { RecentsDialog } from "./recents-dialog";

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

function Recents({ first, chats = [] }: { first: RecentsView; chats?: RecentsChat[] }) {
  const [view, setView] = useState(first);
  return (
    <I18nProvider i18n={i18n}>
      <RecentsDialog
        chats={chats}
        spaceNames={
          new Map([
            ["space-a", "Personal"],
            ["space-b", "Work"],
          ])
        }
        activity={[]}
        view={view}
        onViewChange={setView}
        onOpenChat={() => undefined}
        onClose={() => undefined}
      />
    </I18nProvider>
  );
}

function render(view: RecentsView, chats: RecentsChat[] = []) {
  act(() => root.render(<Recents first={view} chats={chats} />));
}

function press(day: string, key: string) {
  const cell = dayCell(day);
  act(() => {
    cell.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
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

it("keeps focus on the calendar when midnight starts a new week", () => {
  vi.setSystemTime(new Date(2026, 11, 12, 23, 59, 30));
  render("week");
  act(() => dayCell("2026-12-12").focus());

  act(() => vi.advanceTimersByTime(60_000));

  expect(document.activeElement?.getAttribute("data-day")).toBe("2026-12-13");
});

it("keeps Next focusable and inert at the current period", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  render("month");
  const next = document.querySelector<HTMLButtonElement>('button[aria-label="Next month"]')!;

  clickButton("Next month");

  expect(next.disabled).toBe(false);
  expect(next.getAttribute("aria-disabled")).toBe("true");
  expect(period()).toBe("December 2026");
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

it("moves the Week view to the previous week on ArrowUp", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  render("week");

  press("2026-12-07", "ArrowUp");

  expect(dayCell("2026-11-30").getAttribute("aria-pressed")).toBe("true");
  expect(period()).toContain("Nov 29");
});

it("says there are no chats for a Week with no activity and no day picked", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  render("week");
  clickButton("Previous week");

  expect(document.querySelector("[data-testid='recents-day']")).toBeNull();
  expect(document.body.textContent).toContain("No chats");
});

it("moves arrow keys from the day that was deselected, not from today", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  render("week");
  act(() => dayCell("2026-12-06").click());
  act(() => dayCell("2026-12-06").click());
  expect(dayCell("2026-12-06").getAttribute("aria-pressed")).toBe("false");

  press("2026-12-06", "ArrowLeft");

  expect(dayCell("2026-12-05").getAttribute("aria-pressed")).toBe("true");
});

it("leaves modified arrows to the shell", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  render("week");
  const back = new KeyboardEvent("keydown", {
    key: "ArrowLeft",
    altKey: true,
    bubbles: true,
    cancelable: true,
  });

  act(() => dayCell("2026-12-07").dispatchEvent(back));

  expect(back.defaultPrevented).toBe(false);
  expect(dayCell("2026-12-07").getAttribute("aria-pressed")).toBe("true");
});

it("starts each view at the top", () => {
  render("list");
  const body = () => document.querySelector<HTMLElement>("[data-recents-body]")!;
  body().scrollTop = 200;

  clickButton("Week");

  expect(body().scrollTop).toBe(0);
});

it("focuses a day of the month opened from Year", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  render("year");
  const march = document.querySelector<HTMLButtonElement>('button[data-month="2026-03-01"]')!;
  act(() => march.click());

  expect(document.activeElement?.getAttribute("data-day")).toBe("2026-03-01");
});

it("shows the space of each chat when there are several", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  const chat = (id: string, spaceId: string) =>
    ({
      kind: "bot",
      chat: { id, spaceId, name: "Research", color: "blue", updatedAt: "2026-12-07T09:00:00.000Z" },
    }) as RecentsChat;
  render("list", [chat("a", "space-a"), chat("b", "space-b")]);

  const rows = [...document.querySelectorAll("[data-testid='recents-chat']")].map(
    (row) => row.textContent,
  );

  expect(rows.some((text) => text?.includes("Personal"))).toBe(true);
  expect(rows.some((text) => text?.includes("Work"))).toBe(true);
  const names = [...document.querySelectorAll("[data-testid='recents-chat'] span.truncate")].map(
    (name) => name.textContent,
  );
  expect(names.filter((name) => name === "Research")).toHaveLength(2);
});

it("names the year of a List date from an earlier year", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  const chat = (id: string, updatedAt: string) =>
    ({
      kind: "bot",
      chat: { id, spaceId: "space-a", name: "Research", color: "blue", updatedAt },
    }) as RecentsChat;
  render("list", [chat("a", "2026-03-03T12:00:00.000Z"), chat("b", "2025-03-03T12:00:00.000Z")]);

  const rows = [...document.querySelectorAll("[data-testid='recents-chat']")].map(
    (row) => row.textContent,
  );

  expect(rows[0]).not.toContain("2026");
  expect(rows[1]).toContain("2025");
});

it("draws a date the local time zone skipped as its own day", () => {
  // Samoa moved across the date line and had no December 30, 2011.
  vi.stubEnv("TZ", "Pacific/Apia");
  vi.setSystemTime(new Date(2011, 11, 31, 12, 0));
  render("week");

  expect(dayCell("2011-12-30").textContent).toContain("30");
  expect(dayCell("2011-12-30").getAttribute("aria-label")).toContain("December 30");
  expect(dayCell("2011-12-31").getAttribute("aria-label")).toContain("December 31");

  press("2011-12-31", "ArrowLeft");

  expect(dayCell("2011-12-30").getAttribute("aria-pressed")).toBe("true");
});
