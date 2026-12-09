import { createHash } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ConnectionSetupError } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";

const ownerDirectory = (root: string, ownerId: string) =>
  join(root, createHash("sha256").update(ownerId).digest("hex").slice(0, 32));

/** Every ancestor must prevent other local users from replacing the next path component. */
export async function checkOwnerProfileRoot(root: string) {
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

export async function removeOwnerCliAccounts(ownerId: string) {
  const root = process.env.RAKAZO_CLI_PROFILE_ROOT;
  if (root && ownerId) {
    await checkOwnerProfileRoot(root);
    await rm(ownerDirectory(root, ownerId), { recursive: true, force: true });
  }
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

/** Stop this turn as soon as the owner or generation is removed on the shared volume. */
export function watchOwnerProfile(home: string, controller: AbortController) {
  const revoke = () =>
    controller.abort(new ClientError("FORBIDDEN", "Your CLI connection was disconnected."));
  const listener = watch(dirname(home), { signal: controller.signal }, (event) => {
    if (event === "rename" && !existsSync(home)) revoke();
  });
  listener.on("error", revoke);
  if (!existsSync(home)) revoke();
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
  const uid = process.getuid?.();
  async function checkDirectory(path: string) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
      throw new ConnectionSetupError("The personal CLI volume must be private to the server.");
    }
  }
  await checkOwnerProfileRoot(root);
  const owner = ownerDirectory(root, ownerId);
  const home = ownerProfileDirectory(root, provider, ownerId, profileId);
  for (const directory of [owner, home, join(home, "run"), join(home, "tmp")]) {
    if (create)
      try {
        await mkdir(directory, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    await checkDirectory(directory);
  }
  return home;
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
