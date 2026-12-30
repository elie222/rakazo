// @vitest-environment ctrl-dom
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RakazoDesktop } from "../../lib/platform/desktop";
import { createQueryRoot } from "../../lib/query/query-root.test-support";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/ui-web")>()),
  toast: { error: toastError },
}));
vi.mock("@rakazo/i18n/app-icon", () => ({ appIconLabel: (icon: string) => icon }));
vi.mock("../../lib/query/rpc", () => ({
  rpc: {},
  rpcForSpace: () => ({}),
  createSpaceRpc: () => ({}),
  selectedSpaceId: () => null,
}));

import { AppIconPicker } from "./AppIconPicker";

let root: ReturnType<typeof createQueryRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createQueryRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete window.rakazoDesktop;
  vi.unstubAllGlobals();
});

function pressed() {
  return container.querySelector("[aria-pressed=true]")?.getAttribute("aria-label");
}

it("goes back to the current icon when the desktop app refuses the change", async () => {
  const set = vi.fn(async () => false);
  window.rakazoDesktop = {
    appIcon: { get: async () => "default", set },
  } as unknown as RakazoDesktop;
  await act(async () => root.render(<AppIconPicker />));
  await vi.waitFor(() => expect(pressed()).toBe("default"));

  await act(async () => container.querySelector<HTMLButtonElement>("[aria-label=cap]")?.click());

  expect(set).toHaveBeenCalledWith("cap");
  await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith("Couldn't change the app icon"));
  expect(pressed()).toBe("default");
});

it("keeps the saved icon when an older refresh finishes late", async () => {
  const refresh = deferred<"default">();
  const key = ["desktop", "appIcon"];
  root.queryClient.setQueryData(key, "default");
  window.rakazoDesktop = {
    appIcon: { get: () => refresh.promise, set: async () => true },
  } as unknown as RakazoDesktop;
  await act(async () => root.render(<AppIconPicker />));
  await act(async () => container.querySelector<HTMLButtonElement>("[aria-label=cap]")?.click());
  await vi.waitFor(() => expect(root.queryClient.getQueryData(key)).toBe("cap"));

  await act(async () => refresh.resolve("default"));
  expect(root.queryClient.getQueryData(key)).toBe("cap");
  expect(pressed()).toBe("cap");
});

it("updates a reopened picker when the previous save succeeds", async () => {
  const result = deferred<boolean>();
  root.queryClient.setDefaultOptions({ queries: { staleTime: 30_000, refetchOnMount: "always" } });
  window.rakazoDesktop = {
    appIcon: { get: async () => "default", set: () => result.promise },
  } as unknown as RakazoDesktop;
  await act(async () => root.render(<AppIconPicker />));
  await vi.waitFor(() => expect(pressed()).toBe("default"));
  await act(async () => container.querySelector<HTMLButtonElement>("[aria-label=cap]")?.click());
  expect(pressed()).toBe("cap");

  await act(async () => root.render(null));
  await act(async () => root.render(<AppIconPicker />));
  expect(pressed()).toBe("default");
  await act(async () => result.resolve(true));
  await vi.waitFor(() => expect(pressed()).toBe("cap"));
});
