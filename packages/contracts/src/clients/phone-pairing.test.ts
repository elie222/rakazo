import { describe, expect, it } from "vitest";
import {
  buildPhonePairingUrl,
  normalizeHttpsOrigin,
  parsePhonePairingUrl,
} from "./phone-pairing.js";

const VALID_CODE = "a".repeat(43);

describe("phone-pairing contracts", () => {
  it("normalizes HTTPS origins and rejects HTTP, paths, and credentials", () => {
    expect(normalizeHttpsOrigin("https://mac-mini.tail1234.ts.net")).toBe(
      "https://mac-mini.tail1234.ts.net",
    );
    expect(normalizeHttpsOrigin("mac-mini.tail1234.ts.net")).toBe(
      "https://mac-mini.tail1234.ts.net",
    );
    expect(normalizeHttpsOrigin("http://192.168.1.20:45173")).toBeNull();
    expect(normalizeHttpsOrigin("https://user:pass@example.com")).toBeNull();
    expect(normalizeHttpsOrigin("https://example.com/path")).toBeNull();
    expect(normalizeHttpsOrigin("https://example.com?q=1")).toBeNull();
    expect(normalizeHttpsOrigin("")).toBeNull();
  });

  it("builds and parses LAN HTTP and HTTPS pairing URLs", () => {
    const lanUrl = buildPhonePairingUrl("http://192.168.1.20:45173", VALID_CODE);
    expect(lanUrl).toBe(
      `rakazo://pair?server=http%3A%2F%2F192.168.1.20%3A45173&code=${VALID_CODE}`,
    );
    expect(parsePhonePairingUrl(lanUrl!)).toEqual({
      ok: true,
      server: "http://192.168.1.20:45173",
      code: VALID_CODE,
    });

    const httpsUrl = buildPhonePairingUrl("https://mac-mini.tail1234.ts.net", VALID_CODE);
    expect(parsePhonePairingUrl(httpsUrl!)).toEqual({
      ok: true,
      server: "https://mac-mini.tail1234.ts.net",
      code: VALID_CODE,
    });
  });

  it("rejects public plain HTTP, bad schemes, embedded paths/credentials, and weak codes", () => {
    expect(buildPhonePairingUrl("http://example.com", VALID_CODE)).toBeNull();
    expect(buildPhonePairingUrl("https://example.com", "short")).toBeNull();

    expect(
      parsePhonePairingUrl(`rakazo://pair?server=http%3A%2F%2Fexample.com&code=${VALID_CODE}`),
    ).toEqual({ ok: false, reason: "insecure-http" });

    expect(
      parsePhonePairingUrl(`https://pair?server=https%3A%2F%2Fexample.com&code=${VALID_CODE}`),
    ).toEqual({ ok: false, reason: "invalid-url" });

    expect(
      parsePhonePairingUrl(
        `rakazo://pair?server=https%3A%2F%2Fexample.com%2Fextra&code=${VALID_CODE}`,
      ),
    ).toEqual({ ok: false, reason: "invalid-url" });

    expect(
      parsePhonePairingUrl(
        `rakazo://pair?server=https%3A%2F%2Fuser%3Apass%40example.com&code=${VALID_CODE}`,
      ),
    ).toEqual({ ok: false, reason: "invalid-url" });

    expect(
      parsePhonePairingUrl("rakazo://pair?server=https%3A%2F%2Fexample.com&code=too-short"),
    ).toEqual({ ok: false, reason: "invalid-code" });
  });
});
