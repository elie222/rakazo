import { toolResultTaintsRun } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { savedLocationSecrets } from "./location-secrets.js";

describe("savedLocationSecrets", () => {
  it("hides a resumed turn's location again, with and without its sign", () => {
    const answer = { status: "ok", latitude: "45.502", longitude: "-73.567" };
    const secrets = savedLocationSecrets("get_current_location", [
      { type: "text", text: JSON.stringify(answer) },
    ]);
    expect(secrets).toEqual(["45.502", "-73.567", "73.567"]);
  });
});

it("lets a location answer leave later reads untainted, since it holds only checked numbers", () => {
  expect(toolResultTaintsRun("get_current_location")).toBe(false);
});
