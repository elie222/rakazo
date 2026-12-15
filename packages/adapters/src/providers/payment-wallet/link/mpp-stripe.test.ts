import { describe, expect, it } from "vitest";
import { readStripeChargeChallenge } from "./mpp-stripe.js";

describe("mpp-stripe lazy SDK loading", () => {
  it("retries loading mppx on the next challenge after a load failure", async () => {
    let attempts = 0;
    const load = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient load failure");
      return import("mppx");
    };

    await expect(readStripeChargeChallenge("Payment ...", load)).rejects.toThrow(
      "transient load failure",
    );
    await expect(readStripeChargeChallenge("Payment ...", load)).resolves.toBeNull();
    expect(attempts).toBe(2);
  });
});
