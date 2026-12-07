// @vitest-environment jsdom

import { deferred } from "@rakazo/core/test-async";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
}));

import { ComputerReleaseActions } from "./computer-release-actions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

it("sends one answer per press and keeps every choice disabled until it settles", async () => {
  const release = deferred<void>();
  const onRelease = vi.fn(() => release.promise);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<ComputerReleaseActions takeoverRequested onRelease={onRelease} />));
  const buttons = [...host.querySelectorAll("button")];
  const done = buttons.find((button) => button.textContent === "I’m done")!;
  const skip = buttons.find((button) => button.textContent === "Skip")!;

  act(() => done.click());
  act(() => skip.click());

  expect(onRelease).toHaveBeenCalledTimes(1);
  expect(onRelease).toHaveBeenCalledWith("done");
  expect(buttons.every((button) => button.disabled)).toBe(true);

  await act(async () => release.resolve());
  expect(buttons.every((button) => !button.disabled)).toBe(true);
});
