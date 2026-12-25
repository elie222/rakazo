// @vitest-environment jsdom
import type { PlanLimits } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ProviderAllowances } from "./PlanUsage";

function plan(name: string, ...used: number[]): PlanLimits {
  return {
    name,
    label: name,
    credentialId: `${name}-${used.join("-")}`,
    windows: used.map((usedPercent, index) => ({
      period: index ? "week" : "session",
      resetsAt: null,
      usedPercent,
    })),
  };
}

it("shows the most room per provider, limited by each connection's fullest window", () => {
  const plans = [
    plan("Claude", 38, 64),
    plan("ChatGPT", 93, 21),
    plan("Claude", 88),
    plan("Offline"),
  ];
  const html = renderToStaticMarkup(<ProviderAllowances plans={plans} />);
  expect(html).toContain("Claude 36% left");
  expect(html).toContain("ChatGPT 7% left");
  expect(html).not.toContain("12% left");
  expect(html).not.toContain("Offline");
});

it("loads each provider's mark after the allowances first render", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<ProviderAllowances plans={[plan("Claude", 40)]} />));
  await vi.waitFor(() => expect(container.querySelector("svg")).not.toBeNull());
  expect(container.textContent).toContain("Claude 60% left");
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
