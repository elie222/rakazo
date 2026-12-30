import assert from "node:assert/strict";
import test from "node:test";
import { findFeature, listFeatures, resolveWebPath } from "./verify-web.mjs";

test("verify-web lists mapped features and resolves parameter-free web routes", () => {
  const all = listFeatures();
  assert.ok(all.length > 20, "expected feature-map to contain product features");

  const signIn = findFeature("sign-in-password");
  assert.ok(signIn);
  assert.equal(resolveWebPath(signIn), "/sign-in");

  const onboarding = findFeature("onboarding");
  assert.ok(onboarding);
  assert.equal(resolveWebPath(onboarding), "/onboarding");

  // Skips required-parameter routes (/invite/:token) and resolves the optional-param /redeem route.
  const invites = findFeature("invites");
  assert.ok(invites);
  assert.equal(resolveWebPath(invites), "/redeem");
  assert.equal(resolveWebPath({ web: ["/invite/:token", "/app/bot/:botId"] }), null);
});

test("verify-web resolves overlay:* and settings:* entries to query-param routes", () => {
  assert.equal(resolveWebPath({ web: ["overlay:mcp", "/admin/plugins"] }), "/app?mcp");
  assert.equal(resolveWebPath({ web: ["overlay:skills"] }), "/app?skills");
  assert.equal(resolveWebPath({ web: ["settings:models"] }), "/app?settings=models");
  assert.equal(resolveWebPath({ web: ["components/Foo.tsx"] }), null);
});
