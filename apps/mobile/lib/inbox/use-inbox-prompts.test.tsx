// @vitest-environment ctrl-dom

import { flush } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useInboxPrompts } from "./use-inbox-prompts";

const prompts = vi.hoisted(() => ({
  passkey: vi.fn(async () => false),
  support: vi.fn(async () => false),
  review: vi.fn(async () => {}),
  selfHosted: true,
}));

vi.mock("../auth/passkey", () => ({ offerPasskeyOnce: prompts.passkey }));
vi.mock("../billing/billing", () => ({ isPaywallShown: () => false }));
vi.mock("../billing/self-hosted-support", () => ({
  offerSelfHostedSupportOnce: prompts.support,
  selfHosted: () => prompts.selfHosted,
}));
vi.mock("../platform/store-review", () => ({ askForReviewIfDue: prompts.review }));

it("waits for the server's answer about the support offer, then follows it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  function Inbox({ enabled }: { enabled?: boolean }) {
    useInboxPrompts(true, "user-1", enabled);
    return null;
  }
  const show = async (enabled?: boolean) => {
    await act(async () => {
      root.render(createElement(Inbox, { enabled }));
      await flush();
    });
  };
  try {
    await show();
    expect(prompts.passkey).not.toHaveBeenCalled();
    expect(prompts.support).not.toHaveBeenCalled();
    expect(prompts.review).not.toHaveBeenCalled();

    await show(false);
    expect(prompts.support).not.toHaveBeenCalled();
    expect(prompts.review).toHaveBeenCalledTimes(1);

    // A refreshed account that says the same runs nothing again.
    await show(false);
    expect(prompts.passkey).toHaveBeenCalledTimes(1);

    await show(true);
    expect(prompts.support).toHaveBeenCalledTimes(1);

    // Hosted accounts have no such offer, so nothing waits for the answer.
    prompts.selfHosted = false;
    prompts.review.mockClear();
    await show();
    expect(prompts.review).toHaveBeenCalledTimes(1);
    await show(true);
    expect(prompts.review).toHaveBeenCalledTimes(1);
    expect(prompts.support).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
