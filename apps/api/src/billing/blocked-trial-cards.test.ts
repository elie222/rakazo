import { describe, expect, it } from "vitest";
import { isBlockedTrialCard, parseBlockedTrialCards } from "./blocked-trial-cards.js";

describe("blocked trial cards", () => {
  it("parses empty and single-predicate rules", () => {
    expect(parseBlockedTrialCards(undefined)).toEqual([]);
    expect(parseBlockedTrialCards("  ")).toEqual([]);
    expect(parseBlockedTrialCards("prepaid, AMEX, gb")).toEqual([
      { funding: "prepaid" },
      { brand: "amex" },
      { country: "GB" },
    ]);
  });

  it("parses combined country, brand, and funding rules in any order", () => {
    expect(parseBlockedTrialCards("gb:visa:debit, debit:mastercard:fr")).toEqual([
      { country: "GB", brand: "visa", funding: "debit" },
      { funding: "debit", brand: "mastercard", country: "FR" },
    ]);
  });

  it("matches a card only when every predicate in a rule matches", () => {
    const rules = parseBlockedTrialCards("prepaid, gb:visa:debit");

    expect(
      isBlockedTrialCard({ cardBrand: "visa", cardFunding: "prepaid", cardCountry: "US" }, rules),
    ).toBe(true);
    expect(
      isBlockedTrialCard({ cardBrand: "visa", cardFunding: "debit", cardCountry: "GB" }, rules),
    ).toBe(true);
    expect(
      isBlockedTrialCard({ cardBrand: "visa", cardFunding: "credit", cardCountry: "GB" }, rules),
    ).toBe(false);
    expect(
      isBlockedTrialCard({ cardBrand: "visa", cardFunding: "debit", cardCountry: "US" }, rules),
    ).toBe(false);
    expect(isBlockedTrialCard({}, rules)).toBe(false);
    expect(
      isBlockedTrialCard({ cardBrand: "visa", cardFunding: "prepaid", cardCountry: "US" }, []),
    ).toBe(false);
  });
});
