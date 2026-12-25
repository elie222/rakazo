import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { linuxComputerBrowsers } from "../../../computers/computer-provider-descriptor.js";

export const appleContainerComputer: ComputerProviderDefinition = {
  capabilities: {
    browsers: linuxComputerBrowsers,
    terminal: true,
    inPlaceUpdate: true,
    forceRestart: false,
    nativeShell: false,
    runsOnUserMachine: false,
    screen: DEFAULT_COMPUTER_SCREEN,
    serverHomeMount: "never",
    serverOwnsStoredTeamHome: true,
    storedHomeIsBackup: false,
    refNamesLatestDisk: true,
    offersHostComputer: true,
    localResources: true,
  },
  env: {
    localVmCli: { name: "LOCAL_VM_CLI" },
    localVmComputerImage: { name: "LOCAL_VM_COMPUTER_IMAGE" },
    localVmCpus: { name: "LOCAL_VM_CPUS" },
    localVmMemory: { name: "LOCAL_VM_MEMORY" },
  },
  async create(opts) {
    const { AppleContainerSandboxProvider } = await import("./apple-container-sandbox.js");
    return new AppleContainerSandboxProvider({
      cli: opts.localVmCli,
      computerImage: opts.localVmComputerImage,
      cpus: opts.localVmCpus,
      memory: opts.localVmMemory,
    });
  },
};
