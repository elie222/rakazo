import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleIpc } from "../ipc/ipc.js";
import {
  bindPendingAppearanceSender,
  commitPendingAppearance,
  preparePendingAppearance,
  registerDesktopAppearance,
} from "../system/appearance.js";
import {
  clearSetup,
  loadUiAppearances,
  readSavedSetup,
  readSetup,
  readUiAppearances,
  savedStartupTarget,
  setupFilePath,
  writeSetup,
  writeUiAppearances,
} from "./setup-store.js";

vi.mock("../ipc/ipc.js", () => ({ handleIpc: vi.fn() }));

let userData: string;

beforeEach(async () => {
  userData = await mkdtemp(path.join(tmpdir(), "rakazo-setup-"));
});

afterEach(async () => {
  await rm(userData, { recursive: true, force: true });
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

  it("round-trips per-server appearance preferences and drops invalid values", async () => {
    await expect(readUiAppearances(userData)).resolves.toEqual({});
    await writeUiAppearances(userData, {
      "https://dark.example.com": "dark",
      "https://light.example.com": "light",
    });
    await expect(readUiAppearances(userData)).resolves.toEqual({
      "https://dark.example.com": "dark",
      "https://light.example.com": "light",
    });

    await writeFile(
      path.join(userData, "ui-appearances.json"),
      JSON.stringify({ "https://ok.example.com": "dark", "https://bad.example.com": "neon" }),
      "utf8",
    );
    await expect(readUiAppearances(userData)).resolves.toEqual({
      "https://ok.example.com": "dark",
    });
  });

  it("reports unreadable or malformed ui-appearances.json instead of treating it as empty", async () => {
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined);
    try {
      await expect(loadUiAppearances(userData)).resolves.toEqual({ appearances: {} });
      expect(warn).not.toHaveBeenCalled();

      const file = path.join(userData, "ui-appearances.json");
      await writeFile(file, "{ not json", "utf8");
      const malformed = await loadUiAppearances(userData);
      expect(malformed.appearances).toEqual({});
      expect(malformed.corruptError).toBeInstanceOf(Error);
      expect(warn).toHaveBeenCalledTimes(1);

      await writeFile(file, "[]", "utf8");
      const nonObject = await loadUiAppearances(userData);
      expect(nonObject.appearances).toEqual({});
      expect(nonObject.corruptError).toBeInstanceOf(Error);
      expect(warn).toHaveBeenCalledTimes(2);

      await writeFile(file, " ".repeat(16 * 1024 + 1), "utf8");
      const oversized = await loadUiAppearances(userData);
      expect(oversized.appearances).toEqual({});
      expect(oversized.corruptError).toBeInstanceOf(Error);
      expect(warn).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
    }
  });

  it("reports corrupt ui-appearances.json via registerDesktopAppearance and refuses to overwrite it", async () => {
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined);
    const onCorrupt = vi.fn();
    vi.mocked(handleIpc).mockClear();
    const file = path.join(userData, "ui-appearances.json");
    await writeFile(file, "{ not json", "utf8");
    const theme = { themeSource: "system" as const, shouldUseDarkColors: false };
    try {
      await registerDesktopAppearance(userData, theme, onCorrupt);
      expect(onCorrupt).toHaveBeenCalledOnce();

      const registered = vi.mocked(handleIpc).mock.calls[0]?.[1] as
        | ((event: { sender: unknown }, pref: unknown) => Promise<void>)
        | undefined;
      expect(registered).toBeDefined();
      const sender = {};
      preparePendingAppearance("https://app.example.com/chat", theme);
      bindPendingAppearanceSender(sender);
      await commitPendingAppearance(theme);
      await registered!({ sender }, "dark");

      expect(theme.themeSource).toBe("dark");
      await expect(readFile(file, "utf8")).resolves.toBe("{ not json");
    } finally {
      warn.mockRestore();
    }
  });
});
