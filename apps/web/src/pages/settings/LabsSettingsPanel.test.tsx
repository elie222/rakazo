// @vitest-environment ctrl-dom

import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createQueryRoot as createRoot } from "../../lib/query/query-root.test-support";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
  SectionHeading: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  toast: { error: toastError },
  Label: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  Switch: ({
    checked,
    disabled,
    onCheckedChange,
    "data-testid": testId,
  }: {
    checked: boolean;
    disabled?: boolean;
    onCheckedChange: (checked: boolean) => void;
    "data-testid"?: string;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      data-testid={testId}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));

const client = vi.hoisted(() => ({ preferences: {} }));
vi.mock("../../lib/query/rpc", () => ({
  rpc: client,
  rpcForSpace: () => client,
  createSpaceRpc: () => client,
  selectedSpaceId: () => null,
}));

import { LabsSettingsPanel } from "./LabsSettingsPanel";

let root: ReturnType<typeof createRoot> | undefined;

afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

async function render(props: React.ComponentProps<typeof LabsSettingsPanel>) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<LabsSettingsPanel {...props} />));
  return container;
}

it("turns Calendar on by toggling the single feature", async () => {
  const onLabToggle = vi.fn(async () => undefined);
  const container = await render({ labs: [], available: ["calendar"], onLabToggle });
  expect(container.textContent).toContain("Calendar");
  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="lab-calendar-toggle"]');
  expect(toggle?.getAttribute("aria-checked")).toBe("false");

  await act(async () => toggle?.click());

  expect(onLabToggle).toHaveBeenCalledExactlyOnceWith("calendar", true, client);
  expect(toastError).not.toHaveBeenCalled();
});

it("turns Calendar off and shows an error when the save fails", async () => {
  const onLabToggle = vi.fn(async () => {
    throw new Error("");
  });
  const container = await render({ labs: ["calendar"], available: ["calendar"], onLabToggle });

  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="lab-calendar-toggle"]')?.click(),
  );

  expect(onLabToggle).toHaveBeenCalledExactlyOnceWith("calendar", false, client);
  expect(toastError).toHaveBeenCalledExactlyOnceWith("Couldn't update Labs");
});

it("holds the switch while the save is in flight and sends one save for a double click", async () => {
  const pending = deferred<void>();
  const onLabToggle = vi.fn(() => pending.promise);
  const container = await render({ labs: [], available: ["calendar"], onLabToggle });
  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="lab-calendar-toggle"]');

  await act(async () => {
    toggle?.click();
    toggle?.click();
  });

  expect(onLabToggle).toHaveBeenCalledTimes(1);
  expect(toggle?.disabled).toBe(true);
  await act(async () => pending.resolve());
  expect(toggle?.disabled).toBe(false);
});
