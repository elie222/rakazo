import { describe, expect, it } from "vitest";
import { isExactNoResponse, isInvisibleOnlyText } from "./silent-reply";

describe("silent reply sentinel", () => {
  it("matches the sentinel alone, once or repeated", () => {
    expect(isExactNoResponse("NO_RESPONSE")).toBe(true);
    expect(isExactNoResponse("  NO_RESPONSE  ")).toBe(true);
    expect(isExactNoResponse("NO_RESPONSENO_RESPONSE")).toBe(true);
  });

  it("does not match prose that merely contains the sentinel", () => {
    expect(isExactNoResponse("NO_RESPONSE but here is the summary")).toBe(false);
    expect(isExactNoResponse("Todo listo.")).toBe(false);
  });

  it("treats a reply made only of invisible characters as silence", () => {
    expect(isExactNoResponse("\u200B")).toBe(true);
    expect(isExactNoResponse("\u200B\u200B\u200B")).toBe(true);
    expect(isExactNoResponse("\uFEFF")).toBe(true);
    expect(isExactNoResponse("\u2060")).toBe(true);
    expect(isExactNoResponse("   ")).toBe(false);
  });

  it("does not treat empty, blank or visible text as an invisible reply", () => {
    expect(isExactNoResponse("")).toBe(false);
    expect(isExactNoResponse("   ")).toBe(false);
    expect(isExactNoResponse("  The draft is posted.  ")).toBe(false);
    expect(isInvisibleOnlyText("")).toBe(false);
    expect(isExactNoResponse("\u200Bdone")).toBe(false);
    expect(isInvisibleOnlyText("\u200Bdone")).toBe(false);
  });
});
