import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearSetup,
  readCloseToTray,
  readSavedSetup,
  readSetup,
  savedStartupTarget,
  setupFilePath,
  writeCloseToTray,
  writeSetup,
} from "./setup-store.js";

let userData: string;

beforeEach(async () => {
  userData = await mkdtemp(path.join(tmpdir(), "rakazo-setup-"));
});

afterEach(async () => {
  await rm(userData, { recursive: true, force: true });
});

describe("close-to-tray preference", () => {
  it("defaults to enabled when no preference is saved", async () => {
    await expect(readCloseToTray(userData)).resolves.toBe(true);
  });

  it.each([
    { stored: "true", expected: true },
    { stored: "false", expected: false },
    { stored: " true\n", expected: true },
    { stored: " false\n", expected: false },
  ])("reads $stored as $expected", async ({ stored, expected }) => {
    await writeFile(path.join(userData, "close-to-tray.txt"), stored, "utf8");
    await expect(readCloseToTray(userData)).resolves.toBe(expected);
  });

  it.each(["", "FALSE", "0", "1", "null", '"false"', "false true", "{}"])(
    "defaults to enabled for a malformed value (%s)",
    async (stored) => {
      await writeFile(path.join(userData, "close-to-tray.txt"), stored, "utf8");
      await expect(readCloseToTray(userData)).resolves.toBe(true);
    },
  );

  it("defaults to enabled when the preference path cannot be read as a file", async () => {
    await mkdir(path.join(userData, "close-to-tray.txt"));
    await expect(readCloseToTray(userData)).resolves.toBe(true);
  });

  it("rejects an oversized file even when trimming it would produce false", async () => {
    await writeFile(path.join(userData, "close-to-tray.txt"), `false${" ".repeat(64)}`, "utf8");
    await expect(readCloseToTray(userData)).resolves.toBe(true);
  });

  it("persists both values and replaces the preference without leaving temporary files", async () => {
    for (const enabled of [true, false]) {
      await writeCloseToTray(userData, enabled);
      await expect(readCloseToTray(userData)).resolves.toBe(enabled);
      await expect(readFile(path.join(userData, "close-to-tray.txt"), "utf8")).resolves.toBe(
        `${enabled}\n`,
      );
      await expect(readdir(userData)).resolves.toEqual(["close-to-tray.txt"]);
    }
  });

  it("creates the user data directory if it does not exist", async () => {
    const nested = path.join(userData, "nested", "profile");
    await writeCloseToTray(nested, false);
    await expect(readCloseToTray(nested)).resolves.toBe(false);
  });

  it.runIf(process.platform !== "win32")("keeps the preference file private", async () => {
    await writeCloseToTray(userData, false);
    const info = await stat(path.join(userData, "close-to-tray.txt"));
    expect(info.mode & 0o777).toBe(0o600);
  });

  it.runIf(process.platform !== "win32")(
    "rejects a final symlink on read and replaces it on write without changing its target",
    async () => {
      const target = path.join(userData, "linked-preference.txt");
      await writeFile(target, "false\n", "utf8");
      await symlink(target, path.join(userData, "close-to-tray.txt"));
      await expect(readCloseToTray(userData)).resolves.toBe(true);
      await writeCloseToTray(userData, true);
      await expect(readCloseToTray(userData)).resolves.toBe(true);
      await expect(readFile(target, "utf8")).resolves.toBe("false\n");
    },
  );
});

describe("setup store", () => {
  it("reports no setup before the first run", async () => {
    await expect(readSetup(userData)).resolves.toBeNull();
  });

  it("keeps the chosen instance across launches", async () => {
    await writeSetup(userData, { mode: "existing", serverUrl: "https://rakazo.example.com" }, []);
    await expect(readSetup(userData)).resolves.toEqual({
      mode: "existing",
      serverUrl: "https://rakazo.example.com",
    });
  });

  it("saves only the earlier servers that still let the file be read back", async () => {
    // The largest headers a server accepts, with values that JSON escaping doubles.
    const headers = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`x-${"a".repeat(250)}${index}`, '"'.repeat(1024)]),
    );
    const servers = Array.from({ length: 5 }, (_, index) => ({
      mode: "existing" as const,
      serverUrl: `https://server-${index}.example.com`,
      headers,
    }));
    const current = { mode: "existing" as const, serverUrl: "https://rakazo.example.com" };

    const kept = await writeSetup(userData, current, servers);

    expect(kept.length).toBeLessThan(servers.length);
    await expect(readSavedSetup(userData)).resolves.toEqual({ setup: current, servers: kept });
  });

  it("clears saved setup so first-run runs again", async () => {
    await writeSetup(userData, { mode: "existing", serverUrl: "https://rakazo.example.com" }, []);
    await clearSetup(userData);
    await expect(readSetup(userData)).resolves.toBeNull();
  });

  it("creates the user data directory when it does not exist yet", async () => {
    const nested = path.join(userData, "nested", "profile");
    await writeSetup(nested, { mode: "new", serverUrl: "http://127.0.0.1:5173" }, []);
    await expect(readSetup(nested)).resolves.toEqual({
      mode: "new",
      serverUrl: "http://127.0.0.1:5173",
    });
  });

  it.runIf(process.platform !== "win32")("keeps the saved address private", async () => {
    await writeSetup(userData, { mode: "existing", serverUrl: "https://rakazo.example.com" }, []);
    const info = await stat(setupFilePath(userData));
    expect(info.mode & 0o777).toBe(0o600);
  });

  it.runIf(process.platform !== "win32")(
    "does not load setup through a final symlink",
    async () => {
      const target = path.join(userData, "linked-setup.json");
      await writeFile(
        target,
        JSON.stringify({ mode: "existing", serverUrl: "https://rakazo.example.com" }),
        "utf8",
      );
      await symlink(target, setupFilePath(userData));

      await expect(readSetup(userData)).resolves.toBeNull();
    },
  );

  it.runIf(process.platform !== "win32")(
    "replaces a final symlink instead of overwriting its target",
    async () => {
      const victim = path.join(userData, "victim.txt");
      await writeFile(victim, "untouched", "utf8");
      await symlink(victim, setupFilePath(userData));

      await writeSetup(userData, { mode: "existing", serverUrl: "https://rakazo.example.com" }, []);

      await expect(readSetup(userData)).resolves.toEqual({
        mode: "existing",
        serverUrl: "https://rakazo.example.com",
      });
      await expect(readFile(victim, "utf8")).resolves.toBe("untouched");
    },
  );

  it("falls back to setup when the saved file is corrupt", async () => {
    await writeFile(setupFilePath(userData), "{ not json", "utf8");
    await expect(readSetup(userData)).resolves.toBeNull();
  });

  it("opens setup for a saved file it cannot read, and Cloud only on a first launch", async () => {
    await expect(savedStartupTarget(userData, { saved: null })).resolves.toMatchObject({
      source: "cloud",
    });
    await writeFile(setupFilePath(userData), "{ not json", "utf8");
    await expect(
      savedStartupTarget(userData, { saved: await readSetup(userData) }),
    ).resolves.toEqual({ kind: "setup" });
  });

  it("does not buffer an oversized saved setup", async () => {
    await writeFile(setupFilePath(userData), " ".repeat(64 * 1024 + 1), "utf8");
    await expect(readSetup(userData)).resolves.toBeNull();
  });
});
