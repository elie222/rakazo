import { describe, expect, it } from "vitest";
import { englishImportNeed } from "./import-need";

describe("englishImportNeed", () => {
  it("preserves prototype-named placeholders when not own properties of values", () => {
    expect(
      englishImportNeed({
        id: "test",
        message: "Use {toString} and {constructor} with {provider}",
        values: { provider: "OpenAI" },
      }),
    ).toBe("Use {toString} and {constructor} with OpenAI");
  });
});
