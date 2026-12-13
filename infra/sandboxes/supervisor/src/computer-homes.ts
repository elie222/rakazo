import { createHash } from "node:crypto";
import type Docker from "dockerode";
import { sanitizeIdentifier } from "./computer-spec.js";

/**
 * Where computer homes live. `server` (the default) binds the directory the API created under the
 * shared data directory. `volume` gives each computer its own Docker volume on this host, for a
 * supervisor on a machine the API's data directory does not reach; the volume goes with the
 * computer when it is deleted.
 */
export type ComputerHomes = "server" | "volume";

export function resolveComputerHomes(value = process.env.SANDBOX_COMPUTER_HOMES): ComputerHomes {
  if (value === undefined || value.trim() === "" || value === "server") return "server";
  if (value === "volume") return value;
  throw new Error(`Unsupported SANDBOX_COMPUTER_HOMES value: ${value}`);
}

export const COMPUTER_HOME_VOLUME_PREFIX = "rakazo-home-";

export function computerHomeVolumeFor(botId: string) {
  const hash = createHash("sha256").update(botId).digest("hex").slice(0, 32);
  return `${COMPUTER_HOME_VOLUME_PREFIX}${sanitizeIdentifier(botId).slice(0, 32)}-${hash}`;
}

export function homeVolumeMatches(
  mounts: Docker.ContainerInspectInfo["HostConfig"]["Mounts"],
  volume: { name: string; subpath: string },
) {
  return (
    mounts?.some(
      (mount) =>
        mount.Target === "/home/rakazo" &&
        mount.Type === "volume" &&
        mount.Source === volume.name &&
        (mount.VolumeOptions?.Subpath ?? "") === volume.subpath &&
        !mount.ReadOnly,
    ) ?? false
  );
}
