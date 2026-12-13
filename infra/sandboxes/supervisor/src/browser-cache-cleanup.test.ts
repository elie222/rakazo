import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanChromiumBloatInHome } from "./browser-cache-cleanup.js";

const tempRoots: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rakazo-browser-clean-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("cleanChromiumBloatInHome", () => {
  it("removes Chromium component/cache bloat and stale scoped_dir* while preserving logins and cookies", async () => {
    const home = await makeTempHome();
    const profile = path.join(home, ".browser-profiles", "bot-1");
    const defaultProfile = path.join(profile, "Default");
    await mkdir(path.join(profile, "WasmTtsEngine", "20261211.1"), { recursive: true });
    await mkdir(path.join(profile, "CertificateRevocation", "100"), { recursive: true });
    await mkdir(path.join(profile, "component_crx_cache"), { recursive: true });
    await mkdir(path.join(defaultProfile, "Code Cache"), { recursive: true });
    await mkdir(path.join(defaultProfile, "Local Storage"), { recursive: true });
    await writeFile(path.join(defaultProfile, "Cookies"), "keep-cookies");
    await writeFile(path.join(defaultProfile, "Login Data"), "keep-logins");
    await writeFile(path.join(defaultProfile, "Preferences"), '{"ok":true}');

    const headless = path.join(home, ".config", "chromium-headless");
    const staleScoped = path.join(headless, "scoped_dirOLD123");
    const freshScoped = path.join(headless, "scoped_dirNEW456");
    await mkdir(staleScoped, { recursive: true });
    await mkdir(freshScoped, { recursive: true });

    const nowMs = Date.now();
    const oldDate = new Date(nowMs - 60 * 60 * 1000);
    await utimes(staleScoped, oldDate, oldDate);

    const cleaned = await cleanChromiumBloatInHome(home, nowMs);

    expect(cleaned).toBeGreaterThanOrEqual(5);
    expect(existsSync(path.join(profile, "WasmTtsEngine"))).toBe(false);
    expect(existsSync(path.join(profile, "CertificateRevocation"))).toBe(false);
    expect(existsSync(path.join(profile, "component_crx_cache"))).toBe(false);
    expect(existsSync(path.join(defaultProfile, "Code Cache"))).toBe(false);
    expect(existsSync(staleScoped)).toBe(false);

    // Must preserve user session data and active temp dirs
    expect(existsSync(path.join(defaultProfile, "Cookies"))).toBe(true);
    expect(existsSync(path.join(defaultProfile, "Login Data"))).toBe(true);
    expect(existsSync(path.join(defaultProfile, "Local Storage"))).toBe(true);
    expect(existsSync(path.join(defaultProfile, "Preferences"))).toBe(true);
    expect(existsSync(freshScoped)).toBe(true);
  });
});
