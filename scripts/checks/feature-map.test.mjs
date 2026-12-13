import assert from "node:assert/strict";
import { test } from "node:test";
import { findDrift, readInventory } from "../feature-map/parity.mjs";

// Places a client gained or lost are a report, not a failure; a malformed entry is a mistake in the map.
const clientPlace = /^Not in the feature map: |^[\w-]+: \w+ has no /;

test("the feature map's own entries are well formed", () => {
  const problems = findDrift(readInventory()).filter((problem) => !clientPlace.test(problem));
  assert.deepEqual(
    problems,
    [],
    `Fix scripts/feature-map/feature-map.mjs:\n${problems.join("\n")}`,
  );
});

test("a client place the map does not name is reported", () => {
  const inventory = readInventory();
  inventory.mobile.push("brand-new-screen");
  assert.ok(findDrift(inventory).includes("Not in the feature map: mobile brand-new-screen"));
});

test("standalone page routes declared in a mapped array show up in the inventory", () => {
  const routes = readInventory().web;
  for (const route of [
    "/page/:pageId",
    "/page/:pageId/email",
    "/page/:pageId/print",
    "/page/:pageId/print/email",
  ]) {
    assert.ok(routes.includes(route), `Missing ${route}`);
  }
});
