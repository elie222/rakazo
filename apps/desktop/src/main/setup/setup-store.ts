import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { DesktopSetup } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import {
  parseStoredServers,
  parseStoredSetup,
  resolveStartupTarget,
  SETUP_FILE_NAME,
  serializeSetup,
} from "./setup-config.js";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;
const MAX_SETUP_BYTES = 64 * 1024;

export function setupFilePath(userDataDir: string): string {
  return path.join(userDataDir, SETUP_FILE_NAME);
}

/** Returns null when setup has not run yet, or when the saved file is unusable. */
export async function readSetup(userDataDir: string): Promise<DesktopSetup | null> {
  const raw = await readPrivateFile(setupFilePath(userDataDir), MAX_SETUP_BYTES);
  if (raw === null) return null;
  return parseStoredSetup(raw);
}

/** The current setup and the servers saved besides it; none when the file is missing or unusable. */
export async function readSavedSetup(
  userDataDir: string,
): Promise<{ setup: DesktopSetup | null; servers: DesktopSetup[] }> {
  const raw = await readPrivateFile(setupFilePath(userDataDir), MAX_SETUP_BYTES);
  if (raw === null) return { setup: null, servers: [] };
  return { setup: parseStoredSetup(raw), servers: parseStoredServers(raw) };
}

/** The startup target for what is saved here, readable or not. */
export async function savedStartupTarget(
  userDataDir: string,
  input: Omit<Parameters<typeof resolveStartupTarget>[0], "hasSetupFile">,
) {
  return resolveStartupTarget({ ...input, hasSetupFile: await hasSavedSetup(userDataDir) });
}

/**
 * Whether something is saved where the setup goes, readable or not. Only nothing there means a
 * first launch; any other failure to look counts as saved, so it is not mistaken for one.
 */
async function hasSavedSetup(userDataDir: string): Promise<boolean> {
  try {
    await lstat(setupFilePath(userDataDir));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** Reads a bounded regular file without accepting a final symlink. */
export async function readPrivateFile(file: string, maxBytes: number): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await lstat(file);
    if (!before.isFile() || before.isSymbolicLink()) return null;
    handle = await open(file, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const after = await handle.stat();
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino) return null;

    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.byteLength - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset > maxBytes ? null : buffer.subarray(0, offset).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Saves the setup with as many of `servers` as fit in what a read accepts; returns those. */
export async function writeSetup(
  userDataDir: string,
  setup: DesktopSetup,
  servers: readonly DesktopSetup[],
): Promise<DesktopSetup[]> {
  let kept = [...servers];
  let contents = serializeSetup(setup, kept);
  while (kept.length > 0 && Buffer.byteLength(contents) > MAX_SETUP_BYTES) {
    kept = kept.slice(0, -1);
    contents = serializeSetup(setup, kept);
  }
  await mkdir(userDataDir, { recursive: true });
  await writePrivateFile(setupFilePath(userDataDir), contents);
  return kept;
}

/**
 * Writes a file only its owner can read, atomically. Replacing the complete file
 * avoids following a malicious final symlink and leaves either the old or new
 * contents after an interrupted write.
 */
export async function writePrivateFile(destination: string, contents: string): Promise<void> {
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(temporary, "wx", 0o600);
    await file.writeFile(contents, "utf8");
    await file.sync();
    await file.close();
    file = undefined;
    await rename(temporary, destination);
  } finally {
    await file?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** The language the app window last reported, so the next launch starts in it before any page loads. */
const UI_LOCALE_FILE_NAME = "ui-locale.txt";

/** Null before the app window ever reported one; callers validate the tag. */
export async function readUiLocale(userDataDir: string): Promise<string | null> {
  const raw = await readPrivateFile(path.join(userDataDir, UI_LOCALE_FILE_NAME), 64);
  return raw?.trim() || null;
}

export async function writeUiLocale(userDataDir: string, locale: string): Promise<void> {
  await mkdir(userDataDir, { recursive: true });
  await writePrivateFile(path.join(userDataDir, UI_LOCALE_FILE_NAME), `${locale}\n`);
}

export const APPEARANCE_PREFERENCES = ["system", "light", "dark"] as const;
export type DesktopAppearancePreference = (typeof APPEARANCE_PREFERENCES)[number];

export function isDesktopAppearancePreference(
  value: unknown,
): value is DesktopAppearancePreference {
  return (
    typeof value === "string" &&
    APPEARANCE_PREFERENCES.includes(value as DesktopAppearancePreference)
  );
}

/** Appearance preferences keyed by server origin so instances keep independent native frames. */
const UI_APPEARANCE_FILE_NAME = "ui-appearances.json";
const MAX_UI_APPEARANCE_BYTES = 16 * 1024;

export type UiAppearancesLoad = {
  appearances: Record<string, DesktopAppearancePreference>;
  corruptError?: unknown;
};

/** Load per-server appearance preferences and flag unreadable files so saves do not erase them. */
export async function loadUiAppearances(userDataDir: string): Promise<UiAppearancesLoad> {
  const file = path.join(userDataDir, UI_APPEARANCE_FILE_NAME);
  const raw = await readPrivateFile(file, MAX_UI_APPEARANCE_BYTES);
  if (raw === null) {
    try {
      await lstat(file);
      const corruptError = new Error("Unreadable or oversized ui-appearances.json");
      getLogger().warn(corruptError.message);
      return { appearances: {}, corruptError };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { appearances: {} };
      }
      getLogger().warn("Failed to inspect ui-appearances.json", { error });
      return { appearances: {}, corruptError: error };
    }
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      const corruptError = new Error("Invalid ui-appearances.json: expected a JSON object");
      getLogger().warn(corruptError.message);
      return { appearances: {}, corruptError };
    }
    const appearances: Record<string, DesktopAppearancePreference> = {};
    for (const [origin, value] of Object.entries(parsed)) {
      if (isDesktopAppearancePreference(value)) {
        appearances[origin] = value;
      }
    }
    return { appearances };
  } catch (error) {
    getLogger().warn("Ignoring corrupt ui-appearances.json", { error });
    return { appearances: {}, corruptError: error };
  }
}

/** Server-origin map of previously reported appearance preferences; empty before first save. */
export async function readUiAppearances(
  userDataDir: string,
): Promise<Record<string, DesktopAppearancePreference>> {
  return (await loadUiAppearances(userDataDir)).appearances;
}

export async function writeUiAppearances(
  userDataDir: string,
  appearances: Readonly<Record<string, string>>,
): Promise<void> {
  await mkdir(userDataDir, { recursive: true });
  await writePrivateFile(
    path.join(userDataDir, UI_APPEARANCE_FILE_NAME),
    `${JSON.stringify(appearances)}\n`,
  );
}

/** Removes saved setup so the next launch runs first-run again. */
export async function clearSetup(userDataDir: string): Promise<void> {
  await rm(setupFilePath(userDataDir), { force: true });
}
