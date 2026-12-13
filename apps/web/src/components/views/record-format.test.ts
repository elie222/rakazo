import { expect, it } from "vitest";
import { localDateKey } from "./record-format";

it("pads years before 1000 so date inputs accept the key", () => {
  const date = new Date(2000, 5, 15);
  date.setFullYear(999);
  expect(localDateKey(date)).toBe("0999-06-15");
});
