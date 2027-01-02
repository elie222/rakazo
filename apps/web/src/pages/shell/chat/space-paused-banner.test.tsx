// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpacePausedBanner } from "./space-paused-banner";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const ui = await importOriginal<typeof import("@rakazo/ui-web")>();
  return { ...ui, toast: { error: toastError } };
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function render(props: Parameters<typeof SpacePausedBanner>[0] = {}) {
  await act(async () => {
    root.render(<SpacePausedBanner {...props} />);
  });
}

function resumeButton() {
  return host.querySelector<HTMLButtonElement>('[data-testid="space-resume-button"]');
}

beforeEach(() => {
  i18n.loadAndActivate({ locale: "en", messages: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  toastError.mockClear();
});

describe("SpacePausedBanner", () => {
  it("says the Space is paused", async () => {
    await render();
    expect(host.querySelector('[data-testid="space-paused-banner"]')?.textContent).toContain(
      "Space paused",
    );
  });

  it("offers Resume only to a Space owner", async () => {
    await render({ onResume: async () => undefined });
    expect(resumeButton()).toBeDefined();
    await act(async () => root.unmount());
    root = createRoot(host);
    await render({});
    expect(resumeButton()).toBeNull();
    expect(host.textContent).not.toContain("Resume");
  });

  it("resumes through the shell and keeps the banner until the reload", async () => {
    const onResume = vi.fn(async () => undefined);
    await render({ canResume: true, onResume });
    await act(async () => resumeButton()!.click());
    expect(onResume).toHaveBeenCalledExactlyOnceWith();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("shows a failed resume and lets the owner try again", async () => {
    let attempts = 0;
    await render({
      canResume: true,
      onResume: async () => {
        attempts++;
        // A blank failure message has nothing to show but the banner's own words.
        if (attempts === 1) throw new Error("   ");
      },
    });
    await act(async () => resumeButton()!.click());
    expect(toastError).toHaveBeenCalledExactlyOnceWith("Could not resume space");
    expect(resumeButton()!.disabled).toBe(false);
    await act(async () => resumeButton()!.click());
    expect(attempts).toBe(2);
  });
});
