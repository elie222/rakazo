import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { REMOTE_LINUX_COMPUTER_CAPABILITIES } from "../../../computers/computer-provider-descriptor.js";

export const cubicleComputer: ComputerProviderDefinition = {
  capabilities: {
    ...REMOTE_LINUX_COMPUTER_CAPABILITIES,
    sizedUsage: true,
    remoteDiskMount: "in-guest",
  },
  env: { cubicleApiKey: { name: "CUBICLE_API_KEY", required: true } },
  settings: {
    displayName: "Cubicle",
    fields: [{ key: "apiKey", option: "cubicleApiKey", label: "API key", kind: "secret" }],
  },
  async create(opts) {
    const { CubicleSandboxProvider } = await import("./cubicle-sandbox.js");
    return new CubicleSandboxProvider({
      apiKey: opts.cubicleApiKey!,
      onUnsafeStop: opts.onUnsafeStop,
      unreferencedMachines: opts.unreferencedMachines,
    });
  },
};
