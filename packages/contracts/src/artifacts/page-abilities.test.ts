import { describe, expect, it } from "vitest";
import { approvedPageAbilities } from "./page-abilities.js";

describe("approved page abilities", () => {
  it("keeps what the page version uses", () => {
    expect(approvedPageAbilities(["ask"], ["ask", "notify"])).toEqual(["ask"]);
  });

  it("drops an ability the page version does not use", () => {
    expect(approvedPageAbilities(["ask", "notify"], ["notify"])).toEqual(["notify"]);
  });

  it("holds nothing for a page that declares nothing", () => {
    expect(approvedPageAbilities(["ask", "notify"], [])).toEqual([]);
  });

  it("drops an ability this release does not know", () => {
    expect(approvedPageAbilities(["ask", "phone"], ["ask", "phone"])).toEqual(["ask"]);
  });

  it("returns the abilities in a fixed order, whatever order they were asked in", () => {
    expect(approvedPageAbilities(["notify", "ask"], ["ask", "notify"])).toEqual(["ask", "notify"]);
  });
});
