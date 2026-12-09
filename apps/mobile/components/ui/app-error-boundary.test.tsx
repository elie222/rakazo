// @vitest-environment jsdom

import { deferred, flush } from "@rakazo/core/test-async";
import * as SplashScreen from "expo-splash-screen";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyAvailableUpdate,
  canReloadForRecovery,
  reloadAppForRecovery,
} from "../../lib/api/client-update";
import { reportMobileError } from "../../lib/platform/monitoring";
import { completeMobileStartup } from "../../lib/platform/startup";
import { AppErrorBoundary } from "./app-error-boundary";

vi.mock("../../lib/api/client-update", () => ({
  applyAvailableUpdate: vi.fn(async () => false),
  canReloadForRecovery: vi.fn(() => false),
  reloadAppForRecovery: vi.fn(async () => false),
}));
vi.mock("../../lib/platform/monitoring", () => ({ reportMobileError: vi.fn() }));
vi.mock("../../lib/platform/startup", () => ({ completeMobileStartup: vi.fn() }));
vi.mock("expo-splash-screen", () => ({ hideAsync: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/appearance/appearance", () => ({
  mobileTokens: () => ({
    background: "background",
    foreground: "foreground",
    primary: "primary",
    primaryForeground: "primary-foreground",
  }),
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => <span data-spinner="true" />,
  Pressable: (props: { children?: ReactNode; disabled?: boolean; onPress?: () => void }) => (
    <button type="button" disabled={props.disabled} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: ({ accessibilityRole, children }: { accessibilityRole?: string; children?: ReactNode }) =>
    accessibilityRole === "header" ? <h1>{children}</h1> : <span>{children}</span>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

let shouldThrow = true;

function Child() {
  if (shouldThrow) throw new Error("render failed");
  return <div>Recovered content</div>;
}

describe("AppErrorBoundary", () => {
  let root: Root;
  let container: HTMLDivElement;
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    shouldThrow = true;
    vi.clearAllMocks();
    vi.mocked(applyAvailableUpdate).mockResolvedValue(false);
    vi.mocked(canReloadForRecovery).mockReturnValue(false);
    vi.mocked(reloadAppForRecovery).mockResolvedValue(false);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    consoleError.mockRestore();
    vi.unstubAllGlobals();
  });

  it("explains a failure without exposing details and renders the children again after retry", async () => {
    await act(async () =>
      root.render(
        <AppErrorBoundary>
          <Child />
        </AppErrorBoundary>,
      ),
    );

    expect(container.querySelector("h1")?.textContent).toBe("Could not load");
    expect(container.textContent).not.toContain("render failed");
    const retry = container.querySelector("button");
    expect(retry?.textContent).toBe("Try again");
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(reportMobileError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), "react.render");
    expect(SplashScreen.hideAsync).toHaveBeenCalledOnce();
    expect(completeMobileStartup).toHaveBeenCalledOnce();
    expect(applyAvailableUpdate).toHaveBeenCalledOnce();
    const shouldReload = vi.mocked(applyAvailableUpdate).mock.calls[0]?.[0];
    expect(shouldReload?.()).toBe(true);

    shouldThrow = false;
    act(() => retry?.click());

    expect(shouldReload?.()).toBe(false);
    expect(container.textContent).toBe("Recovered content");
    expect(reportMobileError).toHaveBeenCalledOnce();
    expect(SplashScreen.hideAsync).toHaveBeenCalledOnce();
    expect(completeMobileStartup).toHaveBeenCalledOnce();
  });

  it("shows progress and reloads the app when expo-updates is enabled, falling back if reload fails", async () => {
    vi.mocked(canReloadForRecovery).mockReturnValue(true);
    const recovery = deferred<boolean>();
    vi.mocked(reloadAppForRecovery).mockReturnValueOnce(recovery.promise);

    await act(async () =>
      root.render(
        <AppErrorBoundary>
          <Child />
        </AppErrorBoundary>,
      ),
    );

    const retry = container.querySelector("button");
    act(() => {
      retry?.click();
      retry?.click();
    });

    expect(reloadAppForRecovery).toHaveBeenCalledOnce();
    expect(retry?.disabled).toBe(true);
    expect(container.querySelector("[data-spinner='true']")).not.toBeNull();

    shouldThrow = false;
    await act(async () => {
      recovery.resolve(false);
      await flush();
    });

    expect(container.textContent).toBe("Recovered content");
  });
});
