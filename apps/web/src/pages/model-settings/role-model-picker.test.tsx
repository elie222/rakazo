// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RoleModelPicker } from "./role-model-picker";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) => String.raw(parts, ...values),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = () => {};
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const connection = (account: string) =>
  Array.from({ length: 6 }, (_, index) => ({
    id: `model-${index}`,
    label: `Model ${index}`,
    provider: "anthropic",
    providerName: `Claude (${account})`,
    credentialId: account,
    billing: "",
  }));

it("jumps the list to a connection picked from the rail", async () => {
  await act(async () =>
    root.render(
      <RoleModelPicker
        trigger={<button type="button">Choose</button>}
        label="Choose"
        options={[...connection("Personal"), ...connection("Work")]}
        providers={[]}
        onPick={() => {}}
        onConnect={() => {}}
      />,
    ),
  );
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Choose")!
      .click(),
  );
  const rail = (name: string) =>
    document.querySelector<HTMLButtonElement>(
      `[aria-label="Connections"] button[aria-label="${name}"]`,
    )!;
  expect(rail("Claude (Personal)").getAttribute("aria-current")).toBe("true");
  await act(async () => rail("Claude (Work)").click());
  const active = document.querySelector("[cmdk-item][data-selected=true]")!;
  expect(active.closest<HTMLElement>("[cmdk-group]")!.dataset.connection).toBe("Claude (Work)");
  expect(rail("Claude (Work)").getAttribute("aria-current")).toBe("true");
  expect(rail("Claude (Personal)").hasAttribute("aria-current")).toBe(false);
});

it("leaves Enter on a rail mark to the mark instead of picking a model", async () => {
  const onPick = vi.fn();
  await act(async () =>
    root.render(
      <RoleModelPicker
        trigger={<button type="button">Choose</button>}
        label="Choose"
        options={[...connection("Personal"), ...connection("Work")]}
        providers={[]}
        onPick={onPick}
        onConnect={() => {}}
      />,
    ),
  );
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Choose")!
      .click(),
  );
  const mark = document.querySelector<HTMLButtonElement>(
    '[aria-label="Connections"] button[aria-label="Claude (Work)"]',
  )!;
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  await act(async () => mark.dispatchEvent(enter));
  expect(enter.defaultPrevented).toBe(false);
  expect(onPick).not.toHaveBeenCalled();
});

it("gives a credits group a letter, not the logo of one of its models' providers", async () => {
  const credits = connection("Credits").map((option) => ({
    ...option,
    providerName: "Rakazo credits",
    credentialId: undefined,
    creditOfferingId: "offering",
  }));
  await act(async () =>
    root.render(
      <RoleModelPicker
        trigger={<button type="button">Choose</button>}
        label="Choose"
        options={[...credits, ...connection("Personal")]}
        providers={[]}
        onPick={() => {}}
        onConnect={() => {}}
      />,
    ),
  );
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Choose")!
      .click(),
  );
  const mark = (name: string) =>
    document.querySelector(`[aria-label="Connections"] button[aria-label="${name}"]`)!;
  expect(mark("Rakazo credits").querySelector("svg")).toBeNull();
  expect(mark("Rakazo credits").textContent).toBe("R");
  expect(mark("Claude (Personal)").querySelector("svg")).not.toBeNull();
});
