import assert from "node:assert/strict";
import { test } from "node:test";
import { findDrift, readInventory } from "../feature-map/parity.mjs";

test("the feature map names every route, settings section and pane the clients have", () => {
  const drift = findDrift(readInventory());
  assert.deepEqual(drift, [], `Update scripts/feature-map/feature-map.mjs:\n${drift.join("\n")}`);
});

test("a client place the map does not name is reported", () => {
  const inventory = readInventory();
  inventory.mobile.push("brand-new-screen");
  assert.deepEqual(findDrift(inventory), ["Not in the feature map: mobile brand-new-screen"]);
});
