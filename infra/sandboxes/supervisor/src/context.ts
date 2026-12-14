import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { uploadSizeFromEnv } from "@rakazo/core";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import { resolveSupervisorToken } from "@rakazo/core/node/secrets-guard";
import Docker from "dockerode";
import { resolveComputerGpu } from "./computer-gpu.js";
import { resolveComputerHomes } from "./computer-homes.js";
import { computerImageEnsurer } from "./computer-image.js";
import {
  assertComputerMountSources,
  COMPUTER_IMAGE,
  resolveComputerBrowserProxyPacUrl,
  resolveComputerComputeGpus,
  resolveComputerDns,
  resolveComputerEgressMode,
  resolveComputerMounts,
  resolveScreenNetworkMode,
  resolveTeamScreenLimit,
} from "./computer-spec.js";
import { resolveComputerSubnets } from "./computer-subnets.js";

loadRootEnv();

const dockerSocketPath = resolveDockerSocketPath();
export const docker = dockerSocketPath
  ? new Docker({ socketPath: dockerSocketPath })
  : new Docker();
const computerContext =
  process.env.RAKAZO_COMPUTER_CONTEXT ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../computer");
export const ensureComputerImage = computerImageEnsurer(docker, COMPUTER_IMAGE, computerContext);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const dataDir = path.resolve(repositoryRoot, process.env.DATA_DIR ?? "./data");
export let supervisorInfo: Docker.ContainerInspectInfo | undefined;
export const supervisorToken = resolveSupervisorToken(process.env);
export const screenNetworkMode = resolveScreenNetworkMode(process.env.SANDBOX_SCREEN_NETWORK);
export const computerEgressSetting = resolveComputerEgressMode();
if (computerEgressSetting === "governed" && screenNetworkMode === "internal") {
  throw new Error(
    "SANDBOX_COMPUTER_EGRESS=governed needs a network per computer; SANDBOX_SCREEN_NETWORK=internal shares one",
  );
}
export const computerDns = resolveComputerDns();
// Docker's embedded resolver forwards from the host's own network unless a computer names its
// servers, so governed computers must name them: their lookups then leave through the
// computer's network, where the control plane's grants decide whether they get out.
// Governed networks and their DNS rules are IPv4-only.
if (computerEgressSetting === "governed" && !computerDns?.every((server) => isIPv4(server))) {
  throw new Error("SANDBOX_COMPUTER_EGRESS=governed needs IPv4 servers in SANDBOX_COMPUTER_DNS");
}
export const computerHomes = resolveComputerHomes();
export const computerSubnets = resolveComputerSubnets();
export const computerComputeGpus = resolveComputerComputeGpus();
export const computerBrowserProxyPacUrl = resolveComputerBrowserProxyPacUrl();
export const computerMounts = resolveComputerMounts(undefined, [dataDir, dockerSocketPath]);
// Docker follows symlinks in a bind source, so also check where a locally visible source points.
assertComputerMountSources(
  computerMounts.map((mount) => ({
    ...mount,
    source: existsSync(mount.source) ? realpathSync(mount.source) : mount.source,
  })),
  [dataDir, dockerSocketPath],
);
// A configured render node the supervisor cannot see or verify stops it here, at startup.
export const computerGpu = resolveComputerGpu();
export const teamScreenLimit = resolveTeamScreenLimit();
// Host-run supervisors on Docker Desktop (macOS/Windows) cannot reach container
// IPs, so computer control must use a published loopback port instead.
export const controlViaLoopback = process.env.SANDBOX_CONTROL_VIA_LOOPBACK === "true";
export const maxUploadSizeBytes = uploadSizeFromEnv(process.env);

export function resolveDockerSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
) {
  if (env.DOCKER_HOST) return undefined;
  if (env.DOCKER_SOCKET) return env.DOCKER_SOCKET;
  if (platform === "darwin") {
    const userSocket = path.join(env.HOME ?? homedir(), ".docker", "run", "docker.sock");
    if (existsSync(userSocket)) return userSocket;
  }
  return platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock";
}

export async function inspectSupervisorContainer(
  readMountInfo = () => readFileSync("/proc/self/mountinfo", "utf8"),
) {
  if (supervisorInfo || !process.env.HOSTNAME) return supervisorInfo;
  const inspect = async (id: string) => {
    try {
      return await docker.getContainer(id).inspect();
    } catch {
      return undefined;
    }
  };
  supervisorInfo = await inspect(process.env.HOSTNAME);
  // A container recreated from a copied config keeps the old container's
  // hostname, so HOSTNAME can name a container that no longer exists (#8565).
  // The runtime bind-mounts /etc/hostname from the container's own directory.
  const ownId = supervisorInfo ? undefined : ownContainerId(readMountInfo);
  if (ownId) supervisorInfo = await inspect(ownId);
  return supervisorInfo;
}

function ownContainerId(readMountInfo: () => string) {
  let mountInfo: string;
  try {
    mountInfo = readMountInfo();
  } catch {
    return undefined;
  }
  for (const line of mountInfo.split("\n")) {
    const [, , , root, mountPoint] = line.split(" ");
    if (mountPoint !== "/etc/hostname") continue;
    const id = root?.match(/\/([0-9a-f]{64})\/(?:userdata\/)?hostname$/)?.[1];
    if (id) return id;
  }
  return undefined;
}
