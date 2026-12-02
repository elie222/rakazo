import { describe, expect, it } from "vitest";
import { approvedPageAbilities, knownPageAbilities } from "./page-abilities.js";

describe("approved page abilities", () => {
  it("keeps what the page version uses", () => {
    expect(approvedPageAbilities(knownPageAbilities(["ask"]), ["ask", "notify"])).toEqual(["ask"]);
  });

  it("drops an ability the page version does not use", () => {
    expect(approvedPageAbilities(knownPageAbilities(["ask", "notify"]), ["notify"])).toEqual([
      "notify",
    ]);
  });

  it("holds nothing for a page that declares nothing", () => {
    expect(approvedPageAbilities(knownPageAbilities(["ask", "notify"]), [])).toEqual([]);
  });

  it("drops an ability this release does not know", () => {
    expect(approvedPageAbilities(knownPageAbilities(["ask", "phone"]), ["ask", "phone"])).toEqual([
      "ask",
    ]);
  });

  it("returns the abilities in a fixed order, whatever order they were asked in", () => {
    expect(approvedPageAbilities(knownPageAbilities(["notify", "ask"]), ["ask", "notify"])).toEqual(
      ["ask", "notify"],
    );
  });
});
