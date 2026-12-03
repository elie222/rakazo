import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { raw } from "../../../computers/computer-provider-descriptor.js";

export const groundboxComputer: ComputerProviderDefinition = {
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
  },
  env: {
    groundboxApiKey: { name: "GROUNDBOX_API_KEY", required: true },
    groundboxApiUrl: { name: "GROUNDBOX_API_URL", read: raw },
    groundboxOAuthClientId: { name: "GROUNDBOX_OAUTH_CLIENT_ID" },
  },
  settings: {
    displayName: "Groundbox",
    perAccount: true,
    fields: [{ key: "apiKey", option: "groundboxApiKey", label: "API key", kind: "secret" }],
    // Groundbox's app is public (PKCE, no secret). A person without an account makes one on the way.
    signIn: {
      authorizeUrl: "https://api.groundbox.dev/oauth/authorize",
      tokenUrl: "https://api.groundbox.dev/oauth/token",
      revokeUrl: "https://api.groundbox.dev/oauth/revoke",
      scopes: ["sandboxes:read", "sandboxes:write"],
      clientId: "groundboxOAuthClientId",
      credential: "groundboxApiKey",
    },
  },
  async create(opts) {
    const { GroundboxSandboxProvider } = await import("./groundbox-sandbox.js");
    return new GroundboxSandboxProvider({
      apiKey: opts.accessToken ?? opts.groundboxApiKey!,
      apiUrl: opts.groundboxApiUrl,
      unreferencedMachines: opts.unreferencedMachines,
    });
  },
};
