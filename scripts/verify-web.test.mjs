import assert from "node:assert/strict";
import test from "node:test";
import { findFeature, listFeatures, resolveWebPath } from "./verify-web.mjs";

test("verify-web lists mapped features and resolves direct web routes", () => {
  const all = listFeatures();
  assert.ok(all.length > 20, "expected feature-map to contain product features");

  const signIn = findFeature("sign-in-password");
  assert.ok(signIn);
  assert.equal(resolveWebPath(signIn), "/sign-in");

  const onboarding = findFeature("onboarding");
  assert.ok(onboarding);
  assert.equal(resolveWebPath(onboarding), "/onboarding");

  const invites = findFeature("invites");
  assert.ok(invites);
  assert.equal(resolveWebPath(invites), "/invite/sample");
});

test("verify-web resolves settings:* entries to query-param routes", () => {
  assert.equal(resolveWebPath({ web: ["settings:models"] }), "/app?settings=models");
  assert.equal(resolveWebPath({ web: ["components/Foo.tsx"] }), null);
});
