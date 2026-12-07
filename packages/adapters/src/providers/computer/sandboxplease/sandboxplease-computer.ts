import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";

export const sandboxpleaseComputer: ComputerProviderDefinition = {
  capabilities: {
    terminal: false,
    inPlaceUpdate: true,
    nativeShell: false,
    runsOnUserMachine: false,
    screen: DEFAULT_COMPUTER_SCREEN,
    serverHomeMount: "never",
    serverOwnsStoredTeamHome: true,
    storedHomeIsBackup: false,
    sizedUsage: true,
  },
  env: {
    sandboxpleaseApiKey: { name: "SANDBOXPLEASE_API_KEY", required: true },
    sandboxpleaseSandbox: { name: "SANDBOXPLEASE_SANDBOX" },
  },
  settings: {
    displayName: "SandboxPlease",
    fields: [
      { key: "apiKey", option: "sandboxpleaseApiKey", label: "API key", kind: "secret" },
      {
        key: "sandbox",
        option: "sandboxpleaseSandbox",
        label: "Provider",
        kind: "text",
        placeholder: "e2b",
        advanced: true,
      },
    ],
  },
  async create(opts) {
    const { SandboxPleaseSandboxProvider } = await import("./sandboxplease-sandbox.js");
    return new SandboxPleaseSandboxProvider({
      apiKey: opts.sandboxpleaseApiKey!,
      sandbox: opts.sandboxpleaseSandbox,
      onUnsafeStop: opts.onUnsafeStop,
      unreferencedMachines: opts.unreferencedMachines,
    });
  },
};
