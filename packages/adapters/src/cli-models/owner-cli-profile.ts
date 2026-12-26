import { createHash } from "node:crypto";
import { constants, watch } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { ConnectionSetupError } from "@rakazo/contracts";
import { ClientError, WakeLatch } from "@rakazo/core";
import { accountPreferencesChangesScope, spaceChangesTopic } from "@rakazo/db";
import { z } from "zod";
import { isPrivateDirectory, privateDirectory } from "./cli-process.js";

/** The operator's private volume is shared by the API and worker. */
export function ownerCliProfileRoot() {
  return process.env.RAKAZO_CLI_PROFILE_ROOT;
}

const ownerDirectory = (root: string, ownerId: string) =>
  join(root, createHash("sha256").update(ownerId).digest("hex").slice(0, 32));

/** Every ancestor must prevent other local users from replacing the next path component. */
async function checkOwnerProfileRoot(root: string) {
  if (
    process.platform !== "linux" ||
    !isAbsolute(root) ||
    root.split("/").some((part) => part === ".." || part === ".")
  ) {
    throw new ConnectionSetupError("Use an absolute, private Linux profile volume.");
  }
  const uid = process.getuid?.();
  const canonicalRoot = resolve(root);
  for (let path = canonicalRoot; ; path = dirname(path)) {
    const info = await lstat(path);
    const privateRoot = path === canonicalRoot;
    const trusted = info.uid === uid || (!privateRoot && info.uid === 0);
    const writable = (info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0;
    if (!info.isDirectory() || !trusted || writable || (privateRoot && (info.mode & 0o077) !== 0))
      throw new ConnectionSetupError("Mount the private CLI volume under a trusted directory.");
    if (dirname(path) === path) break;
  }
}

async function requireVolumeMarker(volume: string) {
  // A different initialized volume can also have an empty owner directory.
  // Check the operator's pinned identity before interpreting a missing login as retired.
  const id = z.uuid().safeParse(process.env.RAKAZO_CLI_VOLUME_ID).data;
  if (!id) throw new ConnectionSetupError("Configure the private CLI volume identity.");
  const marker = join(volume, ".rakazo-cli-volume");
  try {
    if (
      (await privateDirectory(marker, false)) &&
      (await privateDirectory(join(marker, id), false))
    )
      return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  throw new ConnectionSetupError("Mount the private CLI volume before signing in.");
}

export async function checkOwnerSignInVolume(root: string) {
  await checkOwnerProfileRoot(root);
  await requireVolumeMarker(root);
}

/** Keep the checked mount open until the CLI exits. A child needs the parent's
 * descriptor path since its own descriptor table is different. */
async function openOwnerVolume(root: string) {
  await checkOwnerProfileRoot(root);
  const handle = await open(root, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (!isPrivateDirectory(await handle.stat()))
      throw new ConnectionSetupError("The personal CLI volume must be private to the server.");
    const volume = `/proc/${process.pid}/fd/${handle.fd}`;
    await requireVolumeMarker(volume);
    return { volume, [Symbol.asyncDispose]: () => handle.close() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function removeProfileDirectory(root: string, directory: (volume: string) => string) {
  await using mounted = await openOwnerVolume(root);
  await rm(directory(mounted.volume), { recursive: true, force: true });
}

export async function removeOwnerCliAccounts(ownerId: string) {
  const root = ownerCliProfileRoot();
  if (!root || !ownerId)
    throw new ConnectionSetupError("Mount the personal CLI volume to retire these profiles.");
  await removeProfileDirectory(root, (volume) => ownerDirectory(volume, ownerId));
}

export function ownerProfileDirectory(
  root: string,
  provider: string,
  ownerId: string,
  profileId: string,
) {
  const name = createHash("sha256")
    .update(JSON.stringify([provider, ownerId, profileId]))
    .digest("hex")
    .slice(0, 32);
  return join(ownerDirectory(root, ownerId), name);
}

export class ProfileWatchError extends ClientError {
  constructor() {
    super("SERVICE_UNAVAILABLE", "Could not monitor the CLI connection. Try again.");
  }
}

/** The directory can survive revocation when storage is down. Recheck the exact login
 * while this turn is active, with at most one outstanding query per turn. */
export async function watchOwnerProfile(
  home: string,
  controller: AbortController,
  current: () => Promise<boolean>,
  {
    ownerId,
    realtime,
    subscribe = watch,
  }: { ownerId: string; realtime?: RealtimeFanout; subscribe?: typeof watch },
) {
  const revoke = () =>
    controller.abort(new ClientError("FORBIDDEN", "Your CLI connection was disconnected."));
  const check = async (failed: boolean) => {
    try {
      await lstat(home);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        revoke();
        return;
      }
      failed = true;
    }
    if (failed) controller.abort(new ProfileWatchError());
  };
  try {
    const listener = subscribe(dirname(home), { signal: controller.signal }, (event) => {
      if (event === "rename") void check(false);
    });
    listener.on("error", () => void check(true));
  } catch {
    return check(true);
  }
  await check(false);
  if (controller.signal.aborted) return;
  // Disconnect and replacement publish after commit. The slow recheck covers
  // missed notifications when storage cleanup also fails.
  const wake = new WakeLatch();
  const unsubscribe = await realtime?.subscribe(
    spaceChangesTopic(accountPreferencesChangesScope(ownerId)),
    () => wake.wake(),
  );
  const recheck = async () => {
    try {
      while (!controller.signal.aborted) {
        await wake.wait(60_000, controller.signal);
        if (!controller.signal.aborted && !(await current())) revoke();
      }
    } finally {
      await unsubscribe?.();
    }
  };
  void recheck().catch(() => controller.abort(new ProfileWatchError()));
}

/** The configured volume is provisioned by the operator, shared by API and workers. */
export async function ownerCliHome(
  root: string,
  provider: string,
  ownerId: string,
  profileId: string,
  create = true,
) {
  if (process.platform !== "linux" || !isAbsolute(root) || !ownerId || !profileId || !provider) {
    throw new ConnectionSetupError("Personal CLI profiles require a private Linux volume.");
  }
  const mounted = await openOwnerVolume(root);
  try {
    const { volume } = mounted;
    const owner = ownerDirectory(volume, ownerId);
    const home = ownerProfileDirectory(volume, provider, ownerId, profileId);
    for (const directory of [owner, home, join(home, "run"), join(home, "tmp")]) {
      if (!(await privateDirectory(directory, create)))
        throw new ConnectionSetupError("The personal CLI volume must be private to the server.");
    }
    return { home, [Symbol.asyncDispose]: mounted[Symbol.asyncDispose] };
  } catch (error) {
    await mounted[Symbol.asyncDispose]();
    throw error;
  }
}

/** A missing directory proves the login is gone only on the mounted volume. */
export async function existingOwnerCliHome(
  root: string,
  provider: string,
  ownerId: string,
  profileId: string,
) {
  try {
    return await ownerCliHome(root, provider, ownerId, profileId, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      const mounted = await checkOwnerSignInVolume(root).then(
        () => true,
        () => false,
      );
      if (mounted) return undefined;
    }
    throw new ClientError("SERVICE_UNAVAILABLE", "Your personal CLI connection is unavailable.");
  }
}

/** Used for both login and ACP, so neither discovers the service account's desktop session. */
export function ownerCliEnvironment(home: string, env: Record<string, string>) {
  return {
    ...env,
    HOME: home,
    TMPDIR: join(home, "tmp"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_RUNTIME_DIR: join(home, "run"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(home, "run", "bus")}`,
  };
}
