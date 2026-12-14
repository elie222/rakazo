import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";

/** The largest file Zipbox reads or writes in one transfer. */
export const ZIPBOX_MAX_TRANSFER_BYTES = 250 * 1024 * 1024;

export const zipboxComputer: ComputerProviderDefinition = {
  capabilities: {
    terminal: true,
    inPlaceUpdate: true,
    nativeShell: false,
    runsOnUserMachine: false,
    screen: DEFAULT_COMPUTER_SCREEN,
    serverHomeMount: "never",
    serverOwnsStoredTeamHome: true,
    storedHomeIsBackup: false,
    sizedUsage: true,
    maxFileBytes: ZIPBOX_MAX_TRANSFER_BYTES,
  },
  env: { zipboxApiKey: { name: "ZIPBOX_API_KEY", required: true } },
  settings: {
    displayName: "Zipbox",
    fields: [{ key: "apiKey", option: "zipboxApiKey", label: "API key", kind: "secret" }],
  },
  async create(opts) {
    const { ZipboxSandboxProvider } = await import("./zipbox-sandbox.js");
    return new ZipboxSandboxProvider({
      apiKey: opts.zipboxApiKey!,
      onUnsafeStop: opts.onUnsafeStop,
      unreferencedMachines: opts.unreferencedMachines,
    });
  },
};
