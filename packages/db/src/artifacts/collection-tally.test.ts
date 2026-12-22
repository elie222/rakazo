import { expect, it } from "vitest";
import { add, emptyTally, tallied } from "./collection-tally.js";

it("balances decimal charges and their refund exactly", () => {
  const tally = emptyTally();
  for (const amount of [0.1, 0.2, -0.3]) add(tally, amount);
  expect(tallied(tally, true)).toEqual({ count: 3, sum: 0, average: 0, min: -0.3, max: 0.2 });
});
