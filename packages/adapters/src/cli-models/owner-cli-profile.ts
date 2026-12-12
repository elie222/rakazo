import { createHash } from "node:crypto";
import { constants, watch } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ConnectionSetupError } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { privateDirectory } from "./cli-process.js";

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
  const mounted = await privateDirectory(join(volume, ".rakazo-cli-volume"), false).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    },
  );
  if (!mounted) throw new ConnectionSetupError("Mount the private CLI volume before signing in.");
}

export async function checkOwnerSignInVolume(root: string) {
  await checkOwnerProfileRoot(root);
  await requireVolumeMarker(root);
}

/** An unmount may expose a private, empty directory at the configured path.
 * Keep the same volume open across the check and deletion. Only an existing
 * target can establish the marker that makes a later retry idempotent. */
export async function removeProfileDirectory(root: string, directory: (volume: string) => string) {
  await checkOwnerProfileRoot(root);
  const handle = await open(root, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const volume = `/proc/self/fd/${handle.fd}`;
    const target = directory(volume);
    const present = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!(await privateDirectory(join(volume, ".rakazo-cli-volume"), Boolean(present))))
      throw new ConnectionSetupError("Mount the private CLI volume to retire this profile.");
    if (present) await rm(target, { recursive: true, force: true });
  } finally {
    await handle.close();
  }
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

export class ProfileWatchError extends Error {
  constructor() {
    super("Could not monitor the CLI connection. Try again.");
  }
}

/** The directory can survive revocation when storage is down. Recheck the exact login
 * while this turn is active, with at most one outstanding query per turn. */
export async function watchOwnerProfile(
  home: string,
  controller: AbortController,
  current: () => Promise<boolean>,
  subscribe = watch,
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
  const recheck = async () => {
    try {
      if (!(await current())) revoke();
    } catch {
      controller.abort(new ProfileWatchError());
    }
    if (!controller.signal.aborted) timer = setTimeout(recheck, 5_000);
  };
  let timer = setTimeout(recheck, 5_000);
  controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
}

/** The configured volume is provisioned by the operator, shared by API and workers. */
export async function ownerCliHome(
  root: string,
  provider: string,
  ownerId: string,
  profileId: string,
  create = true,
): Promise<string> {
  if (process.platform !== "linux" || !isAbsolute(root) || !ownerId || !profileId || !provider) {
    throw new ConnectionSetupError("Personal CLI profiles require a private Linux volume.");
  }
  await checkOwnerProfileRoot(root);
  // Create only on the same volume whose marker we checked. An existing
  // profile can still be opened during an upgrade from an unmarked volume.
  const handle = create
    ? await open(root, constants.O_DIRECTORY | constants.O_NOFOLLOW)
    : undefined;
  try {
    const volume = handle ? `/proc/self/fd/${handle.fd}` : root;
    if (handle) await requireVolumeMarker(volume);
    const owner = ownerDirectory(volume, ownerId);
    const home = ownerProfileDirectory(volume, provider, ownerId, profileId);
    for (const directory of [owner, home, join(home, "run"), join(home, "tmp")]) {
      if (!(await privateDirectory(directory, create)))
        throw new ConnectionSetupError("The personal CLI volume must be private to the server.");
    }
    return ownerProfileDirectory(root, provider, ownerId, profileId);
  } finally {
    await handle?.close();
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
