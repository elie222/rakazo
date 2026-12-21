import assert from "node:assert/strict";
import test from "node:test";
import {
  cookieDomainAppliesToSite,
  cookieDomainCrossesExcluded,
  decodeConnectionCode,
  hostMatchesList,
  isLocalOrPrivateHost,
  isSiteAllowed,
  mapChromeCookie,
  normalizeHost,
  originFromUrl,
  siteKeyFromUrl,
} from "./site-policy.mjs";

test("normalizes hosts (including IPv6 and default ports) and extracts site keys", () => {
  assert.equal(normalizeHost("HTTPS://Example.COM/path"), "example.com");
  assert.equal(normalizeHost("example.com:80"), "example.com");
  assert.equal(normalizeHost("example.com:443"), "example.com");
  assert.equal(normalizeHost("127.0.0.1:8765"), "127.0.0.1:8765");
  assert.equal(normalizeHost("[::1]:8765"), "[::1]:8765");
  assert.equal(normalizeHost("[::1]"), "[::1]");
  assert.equal(normalizeHost("chrome://extensions"), null);
  assert.equal(siteKeyFromUrl("https://app.linear.app/inbox"), "app.linear.app");
  assert.equal(siteKeyFromUrl("http://127.0.0.1:8765/dashboard"), "127.0.0.1:8765");
  assert.equal(siteKeyFromUrl("chrome://settings"), null);
  assert.equal(originFromUrl("http://127.0.0.1:8765/dashboard"), "http://127.0.0.1:8765");
});

test("matches allowlist and blocklist policies with exclusions always winning", () => {
  assert.equal(hostMatchesList("app.linear.app", ["linear.app"]), true);
  assert.equal(hostMatchesList("evil-linear.app", ["linear.app"]), false);
  assert.equal(hostMatchesList("127.0.0.1:8765", ["127.0.0.1:8765"]), true);
  assert.equal(hostMatchesList("127.0.0.1:9999", ["127.0.0.1:8765"]), false);
  assert.equal(hostMatchesList("[::1]:8765", ["[::1]"]), true);
  assert.equal(
    isSiteAllowed("app.linear.app", {
      mode: "allowlist",
      allowedHosts: ["linear.app"],
      excludedHosts: [],
    }),
    true,
  );
  // Explicit exclusions win even when a parent domain is in allowedHosts.
  assert.equal(
    isSiteAllowed("bank.example.com", {
      mode: "allowlist",
      allowedHosts: ["example.com"],
      excludedHosts: ["bank.example.com"],
    }),
    false,
  );
  assert.equal(
    isSiteAllowed("app.example.com", {
      mode: "allowlist",
      allowedHosts: ["example.com"],
      excludedHosts: ["bank.example.com"],
    }),
    true,
  );
  assert.equal(
    isSiteAllowed("bank.example.com", {
      mode: "all",
      allowedHosts: [],
      excludedHosts: ["bank.example.com"],
    }),
    false,
  );
  assert.equal(
    isSiteAllowed("notes.example.com", {
      mode: "all",
      allowedHosts: [],
      excludedHosts: ["bank.example.com"],
    }),
    true,
  );
});

test("checks cookie domain applicability and rejects cookies crossing excluded hosts", () => {
  assert.equal(cookieDomainAppliesToSite(".example.com", "app.example.com", false), true);
  assert.equal(cookieDomainAppliesToSite("example.com", "app.example.com", true), false);
  assert.equal(cookieDomainAppliesToSite(".other.com", "app.example.com", false), false);

  assert.equal(cookieDomainCrossesExcluded(".example.com", ["bank.example.com"], false), true);
  assert.equal(cookieDomainCrossesExcluded("example.com", ["bank.example.com"], true), false);
  assert.equal(cookieDomainCrossesExcluded("app.example.com", ["bank.example.com"], true), false);
  assert.equal(
    cookieDomainCrossesExcluded("sub.bank.example.com", ["bank.example.com"], true),
    true,
  );
});

test("rejects cleartext public DNS hostnames including private-looking prefixes", () => {
  assert.equal(isLocalOrPrivateHost("localhost"), true);
  assert.equal(isLocalOrPrivateHost("127.0.0.1"), true);
  assert.equal(isLocalOrPrivateHost("[::1]"), true);
  assert.equal(isLocalOrPrivateHost("10.0.0.5"), true);
  assert.equal(isLocalOrPrivateHost("192.168.1.50"), true);
  assert.equal(isLocalOrPrivateHost("172.16.0.1"), true);
  assert.equal(isLocalOrPrivateHost("100.64.0.1"), true);

  assert.equal(isLocalOrPrivateHost("10.example.com"), false);
  assert.equal(isLocalOrPrivateHost("192.168.attacker.com"), false);
  assert.equal(isLocalOrPrivateHost("10.256.0.1"), false);
  assert.equal(isLocalOrPrivateHost("rakazo.local"), false);
  assert.equal(isLocalOrPrivateHost("rakazo.internal"), false);
});

test("decodes rks1 connection codes and rejects cleartext public HTTP or malformed inputs", () => {
  const localEncoded = Buffer.from(
    JSON.stringify({
      apiUrl: "http://127.0.0.1:3001/extra",
      token: "rks_test_token_1234567890",
      spaceName: "Home",
    }),
    "utf8",
  ).toString("base64url");
  assert.deepEqual(decodeConnectionCode(`rks1_${localEncoded}`), {
    apiUrl: "http://127.0.0.1:3001",
    token: "rks_test_token_1234567890",
    spaceName: "Home",
  });
  const spoofedHttp = Buffer.from(
    JSON.stringify({
      apiUrl: "http://10.example.com",
      token: "rks_test_token_1234567890",
    }),
    "utf8",
  ).toString("base64url");
  assert.equal(decodeConnectionCode(`rks1_${spoofedHttp}`), null);
  const publicHttps = Buffer.from(
    JSON.stringify({
      apiUrl: "https://rakazo.example.com/",
      token: "rks_test_token_1234567890",
    }),
    "utf8",
  ).toString("base64url");
  assert.deepEqual(decodeConnectionCode(`rks1_${publicHttps}`), {
    apiUrl: "https://rakazo.example.com",
    token: "rks_test_token_1234567890",
    spaceName: "",
  });
  assert.equal(decodeConnectionCode("invalid"), null);
  assert.equal(decodeConnectionCode("rks1_not-json"), null);
});

test("maps Chrome cookies without client-supplied url and preserves unspecified SameSite", () => {
  const mapped = mapChromeCookie({
    name: "sid",
    value: "abc123",
    domain: ".example.com",
    path: "/",
    httpOnly: true,
    secure: false,
    sameSite: "no_restriction",
    session: false,
    hostOnly: false,
    expirationDate: 1900000000,
  });
  assert.equal(mapped.sameSite, "None");
  assert.equal(mapped.secure, true);
  assert.equal(mapped.httpOnly, true);
  assert.equal(mapped.expires, 1900000000);
  assert.equal("url" in mapped, false);

  const unspec = mapChromeCookie({
    name: "sso",
    value: "xyz",
    domain: "app.example.com",
    path: "/",
    httpOnly: false,
    secure: true,
    sameSite: "unspecified",
    session: true,
    hostOnly: true,
  });
  assert.equal("sameSite" in unspec, false);
});
