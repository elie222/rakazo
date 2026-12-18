// @vitest-environment jsdom
import type { PlanLimits } from "@rakazo/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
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
