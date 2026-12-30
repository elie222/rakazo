// @vitest-environment ctrl-dom

import { deferred, flush } from "@rakazo/core/test-async";
import * as SplashScreen from "expo-splash-screen";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportMobileError } from "../../lib/platform/monitoring";
import { completeMobileStartup } from "../../lib/platform/startup";
import { AppErrorBoundary } from "./app-error-boundary";

const updates = vi.hoisted(() => ({
  isEnabled: false,
  createdAt: null as Date | null,
  checkForUpdateAsync: vi.fn<
    () => Promise<{ isAvailable: boolean; isRollBackToEmbedded?: boolean }>
  >(async () => ({ isAvailable: false, isRollBackToEmbedded: false })),
  fetchUpdateAsync: vi.fn<() => Promise<{ isNew: boolean; isRollBackToEmbedded?: boolean }>>(
    async () => ({ isNew: true, isRollBackToEmbedded: false }),
  ),
  reloadAsync: vi.fn<() => Promise<void>>(async () => {}),
}));

vi.mock("expo-updates", () => updates);
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: vi.fn(() => null) }));
vi.mock("../../lib/api/api", () => ({ configureClientBuild: vi.fn() }));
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
  Alert: { alert: vi.fn() },
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Linking: { openURL: vi.fn(async () => true) },
  Platform: { OS: "ios" },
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
    updates.isEnabled = false;
    updates.checkForUpdateAsync
      .mockReset()
      .mockResolvedValue({ isAvailable: false, isRollBackToEmbedded: false });
    updates.fetchUpdateAsync
      .mockReset()
      .mockResolvedValue({ isNew: true, isRollBackToEmbedded: false });
    updates.reloadAsync.mockReset().mockResolvedValue(undefined);
    vi.clearAllMocks();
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
    expect(updates.checkForUpdateAsync).not.toHaveBeenCalled();

    shouldThrow = false;
    act(() => retry?.click());

    expect(container.textContent).toBe("Recovered content");
    expect(reportMobileError).toHaveBeenCalledOnce();
    expect(SplashScreen.hideAsync).toHaveBeenCalledOnce();
    expect(completeMobileStartup).toHaveBeenCalledOnce();
  });

  it("automatically downloads and reloads when a newer OTA update is available on catch", async () => {
    updates.isEnabled = true;
    updates.checkForUpdateAsync.mockResolvedValueOnce({ isAvailable: true });

    await act(async () => {
      root.render(
        <AppErrorBoundary>
          <Child />
        </AppErrorBoundary>,
      );
      await flush();
    });

    expect(updates.checkForUpdateAsync).toHaveBeenCalledOnce();
    expect(updates.fetchUpdateAsync).toHaveBeenCalledOnce();
    expect(updates.reloadAsync).toHaveBeenCalledOnce();
  });

  it("shows progress and reloads the app when expo-updates is enabled, falling back if reload fails", async () => {
    updates.isEnabled = true;
    const reload = deferred<void>();
    updates.reloadAsync.mockReturnValueOnce(reload.promise);

    await act(async () => {
      root.render(
        <AppErrorBoundary>
          <Child />
        </AppErrorBoundary>,
      );
      await flush();
    });

    expect(updates.reloadAsync).not.toHaveBeenCalled();

    const retry = container.querySelector("button");
    await act(async () => {
      retry?.click();
      retry?.click();
      await flush();
    });

    expect(updates.reloadAsync).toHaveBeenCalledOnce();
    expect(retry?.disabled).toBe(true);
    expect(container.querySelector("[data-spinner='true']")).not.toBeNull();

    shouldThrow = false;
    await act(async () => {
      reload.reject(new Error("reload failed"));
      await flush();
    });

    expect(container.textContent).toBe("Recovered content");
  });
});
