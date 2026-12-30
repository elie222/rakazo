import { expect, it } from "vitest";
import { omittedOperationsNotice } from "./integration-summary.js";

it.each([
  [100, 1, "Added the first 100 of 101 operations."],
  [100, 140, "Added the first 100 of 240 operations."],
  [100, 0, null],
  [undefined, undefined, null],
])("says of an import that kept %s and left out %s: %s", (kept, omitted, notice) => {
  expect(omittedOperationsNotice({ operationCount: kept, omittedOperationCount: omitted })).toBe(
    notice,
  );
});
