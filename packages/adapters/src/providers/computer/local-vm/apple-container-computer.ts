import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { REMOTE_LINUX_COMPUTER_CAPABILITIES } from "../../../computers/computer-provider-descriptor.js";

export const appleContainerComputer: ComputerProviderDefinition = {
  capabilities: {
    ...REMOTE_LINUX_COMPUTER_CAPABILITIES,
    offersHostComputer: true,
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
