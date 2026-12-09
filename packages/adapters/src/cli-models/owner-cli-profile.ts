import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { ConnectionSetupError } from "@rakazo/contracts";

/** The configured volume is provisioned by the operator, shared by API and workers. */
export async function ownerCliHome(
  root: string,
  provider: string,
  ownerId: string,
  profileId: string,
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
  await checkDirectory(root);
  const name = createHash("sha256")
    .update(JSON.stringify([provider, ownerId, profileId]))
    .digest("hex");
  const home = join(root, name);
  for (const directory of [home, join(home, "run"), join(home, "tmp")]) {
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
