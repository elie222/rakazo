import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";

export const digitaloceanComputer: ComputerProviderDefinition = {
  capabilities: {
    terminal: true,
    inPlaceUpdate: true,
    nativeShell: false,
    runsOnUserMachine: false,
    screen: DEFAULT_COMPUTER_SCREEN,
    serverHomeMount: "never",
    serverOwnsStoredTeamHome: true,
    storedHomeIsBackup: false,
    sleepStopsMachine: false,
  },
  env: { digitaloceanToken: { name: "DIGITALOCEAN_TOKEN", required: true } },
  settings: {
    displayName: "DigitalOcean",
    fields: [{ key: "token", option: "digitaloceanToken", label: "API token", kind: "secret" }],
  },
  async create(opts) {
    const { DigitalOceanSandboxProvider } = await import("./digitalocean-sandbox.js");
    return new DigitalOceanSandboxProvider({
      token: opts.digitaloceanToken!,
      unreferencedMachines: opts.unreferencedMachines,
    });
  },
};
