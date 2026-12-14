import type * as Mppx from "mppx";
import { describe, expect, it } from "vitest";
import { readStripeChargeChallenge } from "./mpp-stripe.js";

describe("mpp-stripe lazy SDK loading", () => {
  it("clears the cached mppx promise when loading fails so a later call can retry", async () => {
    let attempts = 0;
    const load = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient load failure");
      return {
        Challenge: {
          deserializeList: () => [],
          serialize: () => "",
        },
      } as unknown as typeof Mppx;
    };

    await expect(readStripeChargeChallenge("Payment ...", load)).rejects.toThrow(
      "transient load failure",
    );
    await expect(readStripeChargeChallenge("Payment ...", load)).resolves.toBeNull();
    expect(attempts).toBe(2);
  });
});
