import { describe, expect, it } from "vitest";
import { inSpaceOrder } from "./space-order.js";

const spaces = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
const ids = (list: readonly { id: string }[]) => list.map((space) => space.id);

describe("inSpaceOrder", () => {
  it("puts a full list in the requested order", () => {
    expect(ids(inSpaceOrder(spaces, ["d", "b", "a", "c"]))).toEqual(["d", "b", "a", "c"]);
  });

  it("rearranges a partial list only among the places it already holds", () => {
    expect(ids(inSpaceOrder(spaces, ["c", "a"]))).toEqual(["c", "b", "a", "d"]);
  });

  it("ignores ids not in the list", () => {
    expect(ids(inSpaceOrder(spaces, ["c", "missing", "a"]))).toEqual(["c", "b", "a", "d"]);
    expect(ids(inSpaceOrder(spaces, ["missing"]))).toEqual(["a", "b", "c", "d"]);
  });
});
