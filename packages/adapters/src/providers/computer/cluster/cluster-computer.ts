import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";

/**
 * A computer pinned to one of the deployment's sandbox hosts (computers/cluster). Each host runs
 * the Docker supervisor, so a cluster computer is a Docker computer whose home stays on its host.
 * Computers become this kind only when an operator places a bot on a host; it is never a
 * deployment's provider, so it has no settings and cannot be created on its own.
 */
export const clusterComputer: ComputerProviderDefinition = {
  capabilities: {
    terminal: true,
    inPlaceUpdate: true,
    nativeShell: false,
    runsOnUserMachine: false,
    screen: DEFAULT_COMPUTER_SCREEN,
    serverHomeMount: "never",
    serverOwnsStoredTeamHome: true,
    storedHomeIsBackup: false,
  },
  placedOnly: true,
  async create() {
    throw new Error("Cluster computers are started on the sandbox host their bot is placed on");
  },
};
