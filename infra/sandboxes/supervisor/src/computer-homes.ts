import { createHash } from "node:crypto";
import type Docker from "dockerode";
import { sanitizeIdentifier } from "./computer-spec.js";

/**
 * Where computer homes live. `server` (the default) binds the directory the API created under the
 * shared data directory. `volume` gives each computer its own Docker volume on this host, for a
 * supervisor on a machine the API's data directory does not reach. Like a bound directory, the
 * volume outlives the container, which is replaced on updates and recovery.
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

/**
 * The container mounts the kind of home this start asks for: that volume, or no volume at all,
 * so switching a host's homes back to server directories replaces computers made with volumes.
 */
export function homeMountMatches(
  info: Pick<Docker.ContainerInspectInfo, "HostConfig">,
  storage: { homeVolume?: { name: string; subpath: string } },
) {
  if (storage.homeVolume) return homeVolumeMatches(info.HostConfig.Mounts, storage.homeVolume);
  return !info.HostConfig.Mounts?.some(
    (mount) => mount.Target === "/home/rakazo" && mount.Type === "volume",
  );
}
