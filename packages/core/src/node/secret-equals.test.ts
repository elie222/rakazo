import { describe, expect, it } from "vitest";
import { secretEquals, verifyHexHmac } from "./secret-equals.js";

describe("secretEquals", () => {
  it("rejects a missing or different-length value instead of throwing", () => {
    expect(secretEquals("token", "token")).toBe(true);
    expect(secretEquals("token-longer", "token")).toBe(false);
    expect(secretEquals(undefined, "token")).toBe(false);
    expect(secretEquals(null, "token")).toBe(false);
    expect(secretEquals(Buffer.alloc(31), Buffer.alloc(32))).toBe(false);
  });
});

describe("verifyHexHmac", () => {
  it("checks GitHub's published example signature", () => {
    const signature = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
    expect(verifyHexHmac(signature, "It's a Secret to Everybody", "Hello, World!", "sha256=")).toBe(
      true,
    );
    expect(
      verifyHexHmac(
        signature.toUpperCase(),
        "It's a Secret to Everybody",
        "Hello, World!",
        "sha256=",
      ),
    ).toBe(false);
    expect(verifyHexHmac(signature, "wrong", "Hello, World!", "sha256=")).toBe(false);
  });
});
