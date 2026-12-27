import { expect, it } from "vitest";
import { takeoverLine } from "./phone-call-takeover-lines.js";

it.each([
  ["Spanish", "es-MX"],
  ["español", "es-MX"],
  ["es-ES", "es-MX"],
  ["Canadian French", "fr-CA"],
  ["fr", "fr-CA"],
  ["Portuguese", "en-US"],
  [null, "en-US"],
])("speaks to a call in %s as %s", (language, tag) => {
  expect(takeoverLine("hold", language).language).toBe(tag);
});
