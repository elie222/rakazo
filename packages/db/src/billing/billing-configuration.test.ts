import { describe, expect, it } from "vitest";
import { billingConfiguration } from "./billing-configuration.js";

describe("billing configuration", () => {
  const valid = billingConfiguration()!;
  const load = (value: unknown) =>
    billingConfiguration({ BILLING_CONFIGURATION: JSON.stringify(value) });

  it("sells no plans when unset", () => {
    expect(billingConfiguration({})).toBeUndefined();
  });

  it.each([
    ["empty", ""],
    ["not JSON", "{"],
    ["an empty object", "{}"],
  ])("refuses to start when %s", (_name, raw) => {
    expect(() => billingConfiguration({ BILLING_CONFIGURATION: raw })).toThrow(
      "Invalid BILLING_CONFIGURATION configuration",
    );
  });

  it("refuses a kind without a price and units a kind is not priced in", () => {
    const { video: _video, ...kinds } = valid.kinds;
    expect(() => load({ ...valid, kinds })).toThrow();
    expect(() =>
      load({ ...valid, kinds: { ...valid.kinds, image: { unitPricesUsd: { minute: 1 } } } }),
    ).toThrow();
    expect(
      load({ ...valid, kinds: { ...valid.kinds, meeting: { unitPricesUsd: { minute: 0.02 } } } })
        ?.kinds.meeting,
    ).toEqual({ unitPricesUsd: { minute: 0.02 } });
  });
});
