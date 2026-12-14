import { redactSecrets, toolResultTaintsRun } from "@rakazo/core";
import { expect, it } from "vitest";
import { locationSecrets } from "./location-secrets.js";

it("hides shortened coordinates without hiding digits inside other numbers", () => {
  const secrets = locationSecrets("45.500", "-73.000");
  expect(redactSecrets("45.50, -73.000, 73, 730, 145.5, run-73", secrets)).toBe(
    "[redacted], [redacted], [redacted], 730, 145.5, run-73",
  );
});

it("lets a location answer leave later reads untainted, since it holds only checked numbers", () => {
  expect(toolResultTaintsRun("get_current_location")).toBe(false);
});
