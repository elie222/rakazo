// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`, "");
  return {
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children: ReactNode }) => children,
  };
});
vi.mock("@lingui/core/macro", () => ({
  plural: (count: number, forms: { one: string; other: string }) =>
    (count === 1 ? forms.one : forms.other).replace("#", String(count)),
}));

import { RecentsDialog } from "./recents-dialog";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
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

function render(view: "week" | "month") {
  act(() =>
    root.render(
      <RecentsDialog
        chats={[]}
        activity={[]}
        view={view}
        onViewChange={() => undefined}
        onOpenChat={() => undefined}
        onClose={() => undefined}
      />,
    ),
  );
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

it("names the year of the week it shows", () => {
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  render("week");
  expect(document.querySelector("[data-testid='recents-period']")?.textContent).toContain("2026");
});
