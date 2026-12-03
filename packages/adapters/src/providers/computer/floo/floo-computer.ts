import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { positiveInteger } from "../../../computers/computer-provider-descriptor.js";

export const flooComputer: ComputerProviderDefinition = {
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
  env: {
    flooApiKey: { name: "FLOO_API_KEY", required: true },
    flooOrgId: { name: "FLOO_ORG_ID" },
    flooComputerImage: { name: "FLOO_COMPUTER_IMAGE" },
    flooComputerCpu: positiveInteger("FLOO_COMPUTER_CPU"),
    flooComputerMemoryMib: positiveInteger("FLOO_COMPUTER_MEMORY_MIB"),
    flooComputerKeepWarm: positiveInteger("FLOO_COMPUTER_KEEP_WARM"),
    flooComputerApp: { name: "FLOO_COMPUTER_APP" },
  },
  settings: {
    displayName: "floo",
    fields: [
      { key: "apiKey", option: "flooApiKey", label: "API key", kind: "secret" },
      { key: "orgId", option: "flooOrgId", label: "Org ID", kind: "text" },
    ],
  },
  async create(opts) {
    const { FlooSandboxProvider } = await import("./floo-sandbox.js");
    return new FlooSandboxProvider({
      apiKey: opts.flooApiKey!,
      orgId: opts.flooOrgId,
      app: opts.flooComputerApp,
      computerImage: opts.flooComputerImage,
      cpu: opts.flooComputerCpu,
      memoryMiB: opts.flooComputerMemoryMib,
      keepWarmSeconds: opts.flooComputerKeepWarm,
      unreferencedMachines: opts.unreferencedMachines,
    });
  },
};
