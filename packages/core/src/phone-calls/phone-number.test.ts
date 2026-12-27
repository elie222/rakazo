import { describe, expect, it } from "vitest";
import { callableNumber, displayPhoneNumber } from "./phone-number.js";

describe("callableNumber", () => {
  it("normalizes US and Canadian numbers to E.164", () => {
    expect(callableNumber("(800) 555-0199")).toEqual({ number: "+18005550199" });
    expect(callableNumber("+1 416.555.0123")).toEqual({ number: "+14165550123" });
    expect(callableNumber("1-212-555-0100")).toEqual({ number: "+12125550100" });
    expect(callableNumber("212\u2011555\u22120100")).toEqual({ number: "+12125550100" });
    expect(callableNumber("\u202a+1 416 555 0123\u202c")).toEqual({ number: "+14165550123" });
  });

  it("refuses numbers outside the plan or incomplete", () => {
    expect(callableNumber("+44 20 7946 0958")).toHaveProperty("error");
    expect(callableNumber("555-0199")).toHaveProperty("error");
    expect(callableNumber("call 800 555 0199")).toHaveProperty("error");
  });

  it("refuses emergency, N11 and premium-rate numbers", () => {
    expect(callableNumber("911")).toHaveProperty("error");
    expect(callableNumber("(911) 555-0100")).toHaveProperty("error");
    expect(callableNumber("(212) 411-0100")).toHaveProperty("error");
    expect(callableNumber("(900) 555-0100")).toHaveProperty("error");
    expect(callableNumber("(212) 976-0100")).toHaveProperty("error");
    // Caribbean numbers share +1 but are international, and a classic toll-fraud target.
    expect(callableNumber("+1 876 555 0100")).toHaveProperty("error");
    expect(callableNumber("(809) 555-0100")).toHaveProperty("error");
  });
});

describe("displayPhoneNumber", () => {
  it("formats North American numbers and leaves others alone", () => {
    expect(displayPhoneNumber("+18005550199")).toBe("(800) 555-0199");
    expect(displayPhoneNumber("+442079460958")).toBe("+442079460958");
  });
});
