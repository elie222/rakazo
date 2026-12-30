import { describe, expect, it } from "vitest";
import { createPiiPseudonymizer } from "./pii-pseudonymizer.js";

describe("createPiiPseudonymizer", () => {
  it("keeps tokens consistent across calls within the same scope and supports re-identification", () => {
    const pii = createPiiPseudonymizer();
    const first = pii.pseudonymize("Contact Alice@Example.com or call +1 (555) 123-4567.");
    const second = pii.pseudonymize("Follow up with alice@example.com on 1-555-123-4567.");

    expect(first.text).toBe("Contact [EMAIL_1] or call [PHONE_1].");
    expect(second.text).toBe("Follow up with [EMAIL_1] on [PHONE_1].");
    expect(first.replacements).toEqual([
      { type: "EMAIL", token: "[EMAIL_1]" },
      { type: "PHONE", token: "[PHONE_1]" },
    ]);
    expect(pii.size()).toBe(2);
    expect(pii.reidentify(first.text)).toBe("Contact Alice@Example.com or call +1 (555) 123-4567.");
  });

  it("pseudonymizes Luhn-valid payment cards and leaves invalid digit sequences alone", () => {
    const pii = createPiiPseudonymizer();
    // 4111-1111-1111-1111 is a standard Luhn-valid test card number; 1234567890123456 is not.
    const result = pii.pseudonymize("Card 4111-1111-1111-1111 ref 12345678901234567890");
    expect(result.text).toContain("[CARD_1]");
    expect(result.text).toContain("12345678901234567890");
    expect(result.replacements).toEqual([{ type: "CARD", token: "[CARD_1]" }]);
  });

  it("supports configurable custom national-ID patterns", () => {
    const pii = createPiiPseudonymizer({
      customPatterns: [{ label: "TAX_ID", pattern: /\b\d{2}-\d{7}\b/g }],
    });
    const result = pii.pseudonymize("TIN 12-3456789 and again 12-3456789");
    expect(result.text).toBe("TIN [TAX_ID_1] and again [TAX_ID_1]");
    expect(pii.reidentify(result.text)).toBe("TIN 12-3456789 and again 12-3456789");
  });
});
