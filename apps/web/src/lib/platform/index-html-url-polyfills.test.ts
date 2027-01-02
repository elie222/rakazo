import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

describe("index.html URL polyfills", () => {
  const read = (relative: string) =>
    readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  const html = read("../../../index.html");
  const script = read("../../../public/url-polyfills.js");

  it("loads the classic polyfill script before any module script", () => {
    const tag = '<script src="/url-polyfills.js"></script>';
    const at = html.indexOf(tag);
    const moduleAt = html.indexOf('type="module"');
    expect(at).toBeGreaterThan(-1);
    expect(moduleAt).toBeGreaterThan(-1);
    expect(at).toBeLessThan(moduleAt);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });

  it("fills missing URL static methods without breaking on invalid input", () => {
    function LegacyURL(value: string, base?: string | URL) {
      return new URL(value, base);
    }
    const sandbox = { URL: LegacyURL as unknown as typeof URL };
    runInNewContext(script, sandbox);
    const u = sandbox.URL;

    expect(u.canParse("https://example.com/a")).toBe(true);
    expect(u.canParse("../b", "https://example.com/a/")).toBe(true);
    expect(u.canParse("../b")).toBe(false);
    expect(u.canParse("https://example.com", "bad base")).toBe(false);
    expect(u.parse("https://example.com/a")?.pathname).toBe("/a");
    expect(u.parse("../b")).toBeNull();
  });

  it("keeps native implementations when present", () => {
    const realCanParse = URL.canParse;
    const realParse = URL.parse;
    runInNewContext(script, { URL });
    expect(URL.canParse).toBe(realCanParse);
    expect(URL.parse).toBe(realParse);
  });
});
