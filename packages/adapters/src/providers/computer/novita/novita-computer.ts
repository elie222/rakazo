import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { linuxComputerBrowsers } from "../../../computers/computer-provider-descriptor.js";

export const novitaComputer: ComputerProviderDefinition = {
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
    remoteDiskMount: "in-guest",
  },
  env: {
    novitaApiKey: { name: "NOVITA_API_KEY", required: true },
    sandboxTemplate: { name: "SANDBOX_TEMPLATE" },
  },
  settings: {
    displayName: "Novita",
    fields: [
      { key: "apiKey", option: "novitaApiKey", label: "API key", kind: "secret" },
      { key: "template", option: "sandboxTemplate", label: "Template", kind: "text" },
    ],
  },
  async create(opts) {
    const { NovitaSandboxProvider } = await import("./novita-sandbox.js");
    return new NovitaSandboxProvider({
      apiKey: opts.novitaApiKey!,
      template: opts.sandboxTemplate,
      onUnsafeStop: opts.onUnsafeStop,
    });
  },
};
