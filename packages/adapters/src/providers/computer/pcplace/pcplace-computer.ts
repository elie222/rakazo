import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { linuxComputerBrowsers } from "../../../computers/computer-provider-descriptor.js";

export const pcplaceComputer: ComputerProviderDefinition = {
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
    sizedUsage: true,
  },
  env: { pcplaceApiKey: { name: "PCPLACE_API_KEY", required: true } },
  settings: {
    displayName: "PC Place",
    fields: [{ key: "apiKey", option: "pcplaceApiKey", label: "API token", kind: "secret" }],
  },
  async create(opts) {
    const { PcplaceSandboxProvider } = await import("./pcplace-sandbox.js");
    return new PcplaceSandboxProvider({
      apiKey: opts.pcplaceApiKey!,
      onUnsafeStop: opts.onUnsafeStop,
      unreferencedMachines: opts.unreferencedMachines,
    });
  },
};
