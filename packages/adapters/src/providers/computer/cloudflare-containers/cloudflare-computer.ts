import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { linuxComputerBrowsers } from "../../../computers/computer-provider-descriptor.js";

export const cloudflareComputer: ComputerProviderDefinition = {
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
  },
  env: {
    cloudflareUrl: { name: "CLOUDFLARE_SANDBOX_URL", required: true },
    cloudflareToken: { name: "CLOUDFLARE_SANDBOX_TOKEN", required: true },
    cloudflareInstance: { name: "CLOUDFLARE_SANDBOX_INSTANCE" },
  },
  async create(opts) {
    const [{ CloudflareSandboxProvider }, { CloudflareWorkerClient }] = await Promise.all([
      import("./cloudflare-sandbox.js"),
      import("./cloudflare-client.js"),
    ]);
    return new CloudflareSandboxProvider(
      { instance: opts.cloudflareInstance, unreferencedMachines: opts.unreferencedMachines },
      new CloudflareWorkerClient(opts.cloudflareUrl!, opts.cloudflareToken!),
    );
  },
};
