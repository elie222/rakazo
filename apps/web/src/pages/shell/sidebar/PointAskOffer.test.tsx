// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { RakazoDesktopPointAskSettings } from "@rakazo/contracts";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createQueryRoot } from "../../../lib/query/query-root.test-support";
import { POINT_SETTINGS_KEY } from "../../settings/PointShortcut";
import { PointAskOffer } from "./PointAskOffer";

it("resumes a closed permission guide from the shortcut and starts picking on return only after access is granted", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  const host = document.createElement("div");
  const root = createQueryRoot(host);
  let resume = () => {};
  vi.useFakeTimers();
  let saved: RakazoDesktopPointAskSettings = {
    shortcut: true,
    accelerator: "Alt+Space",
    registered: false,
    tray: true,
    setup: "permissions",
    permissions: { accessibility: true, screen: true },
  };
  const setup = vi.fn(async (action: string) =>
    action === "finish" ? { ...saved, setup: "done", permissions: undefined } : saved,
  );
  vi.stubGlobal("rakazoDesktop", {
    platform: "darwin",
    pointAskSettings: {
      get: async () => saved,
      setup,
      onSetup: (listener: () => void) => {
        resume = listener;
        return () => {
          resume = () => {};
        };
      },
    },
  });
  root.queryClient.setQueryData(POINT_SETTINGS_KEY, saved);
  try {
    await act(async () =>
      root.render(
        <I18nProvider i18n={i18n}>
          <PointAskOffer visible={false} />
        </I18nProvider>,
      ),
    );
    const dialog = () => document.querySelector('[role="dialog"]');
    expect(dialog()).toBeNull();
    await act(async () => resume());
    expect(dialog()).toBeTruthy();
    expect(setup).not.toHaveBeenCalled();
    expect(dialog()?.querySelector('[data-testid="point-ask-shortcut-change"]')).toBeTruthy();
    await act(async () =>
      dialog()?.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')?.click(),
    );
    expect(dialog()).toBeNull();
    saved = { ...saved, registered: true, permissions: { accessibility: false, screen: true } };
    await act(async () => {
      resume();
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(dialog()).toBeTruthy();
    expect(dialog()?.querySelector('[data-testid="point-ask-shortcut-change"]')).toBeNull();
    saved = { ...saved, permissions: { accessibility: true, screen: true } };
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(setup).toHaveBeenCalledWith("finish", undefined);
    expect(dialog()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    root.queryClient.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
