import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { REMOTE_LINUX_COMPUTER_CAPABILITIES } from "../../../computers/computer-provider-descriptor.js";

export const boxdComputer: ComputerProviderDefinition = {
  capabilities: {
    ...REMOTE_LINUX_COMPUTER_CAPABILITIES,
    remoteDiskMount: "in-guest",
  },
  env: {
    boxdApiKey: { name: "BOXD_API_KEY", required: true },
    boxdOrg: { name: "BOXD_ORG" },
  },
  settings: {
    displayName: "Boxd",
    fields: [
      { key: "apiKey", option: "boxdApiKey", label: "API key", kind: "secret" },
      { key: "org", option: "boxdOrg", label: "Organization", kind: "text" },
    ],
  },
  async create(opts) {
    const { createBoxdSandboxProvider } = await import("./boxd-sandbox.js");
    return createBoxdSandboxProvider({
      apiKey: opts.boxdApiKey!,
      org: opts.boxdOrg,
      unreferencedMachines: opts.unreferencedMachines,
    });
  },
};
