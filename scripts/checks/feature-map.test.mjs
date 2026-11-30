import assert from "node:assert/strict";
import { test } from "node:test";
import { findDrift, readInventory } from "../feature-map/parity.mjs";

test("a client place the map does not name is reported", () => {
  const inventory = readInventory();
  inventory.mobile.push("brand-new-screen");
  assert.ok(findDrift(inventory).includes("Not in the feature map: mobile brand-new-screen"));
});
