import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { REMOTE_LINUX_COMPUTER_CAPABILITIES } from "../../../computers/computer-provider-descriptor.js";

export const instaboxComputer: ComputerProviderDefinition = {
  capabilities: {
    ...REMOTE_LINUX_COMPUTER_CAPABILITIES,
    sizedUsage: true,
    remoteDiskMount: "in-guest",
  },
  env: { instaboxApiKey: { name: "INSTABOX_API_KEY", required: true } },
  settings: {
    displayName: "InstaBox",
    fields: [{ key: "apiKey", option: "instaboxApiKey", label: "API key", kind: "secret" }],
  },
  async create(opts) {
    const { InstaboxSandboxProvider } = await import("./instabox-sandbox.js");
    return new InstaboxSandboxProvider({
      apiKey: opts.instaboxApiKey!,
      onUnsafeStop: opts.onUnsafeStop,
      unreferencedMachines: opts.unreferencedMachines,
    });
  },
};
