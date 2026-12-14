import { describe, expect, it } from "vitest";
import { decodePercentEncoded } from "./decode.js";

describe("decodePercentEncoded", () => {
  it("decodes a valid escape instead of returning empty", () => {
    expect(decodePercentEncoded("a%20b")).toBe("a b");
  });

  it.each(["%ZZ", "truncated%", "%E0%A4%A", "%"])(
    "returns an empty string for a malformed value (%s)",
    (value) => {
      expect(decodePercentEncoded(value)).toBe("");
    },
  );
});
