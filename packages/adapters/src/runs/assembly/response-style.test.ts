import { describe, expect, it } from "vitest";
import { responseStyle, responseStyleInstruction } from "./response-style.prompt.js";

describe("response style", () => {
  it("leaves existing conversations unchanged until a style is chosen", () => {
    expect(responseStyleInstruction(responseStyle(null, null))).toBe("");
    expect(responseStyleInstruction(responseStyle(undefined, "unknown"))).toBe("");
  });

  it("inherits the Space choice after clearing a bot override", () => {
    expect(responseStyle("detailed", "concise")).toBe("detailed");
    expect(responseStyle(null, "concise")).toBe("concise");
    expect(responseStyle(undefined, "detailed")).toBe("detailed");
  });

  it("allows a bot to opt out of a Space preference", () => {
    expect(responseStyleInstruction(responseStyle("normal", "detailed"))).toBe("");
    expect(responseStyleInstruction(responseStyle(null, "detailed"))).not.toBe("");
  });
});
