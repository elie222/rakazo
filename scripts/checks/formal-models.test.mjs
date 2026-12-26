import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyModels } from "../formal-models/verify.mjs";

test("formal TLA-ts models pass baseline invariants and catch regression mutations", async () => {
  const summaries = await verifyModels({ quiet: true });
  assert(summaries.length > 0, "Expected at least one formal model to be verified");
});
