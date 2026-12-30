import {
  classifySerenityConnectionSettings,
  normalizeSerenityEndpoint,
  serenityRequiresPrivateEndpoint,
} from "../../../memory/mcp-memory-endpoint.js";
import type { MemoryProviderDefinition } from "../../../memory/memory-provider-descriptor.js";
import { MEMORY_SECRET_MIN_LENGTH } from "../../../memory/memory-provider-descriptor.js";
import { parseRecallBanks } from "../../../memory/recall-banks.js";
import {
  createMnemosyneProvider,
  prepareMnemosyneConnection,
} from "./mnemosyne-memory-provider.js";

export const mnemosyneMemory: MemoryProviderDefinition = {
  settings: {
    displayName: "Mnemosyne",
    fields: [
      {
        key: "endpoint",
        label: "MCP endpoint",
        kind: "text",
        required: true,
        requiredMessage: "Mnemosyne endpoint is required.",
        placeholder: "https://mnemosyne.example.com/mcp",
        scopesSecrets: true,
      },
      {
        // A server on loopback can run without a token.
        key: "token",
        label: "Bearer token",
        kind: "secret",
        required: false,
        minLength: MEMORY_SECRET_MIN_LENGTH,
      },
      {
        key: "recallBanks",
        label: "Recall from banks",
        kind: "list",
        required: false,
        maxLength: 2048,
        advanced: true,
        // The token can read other banks, so the banks recalled are part of what it reaches.
        scopesSecrets: true,
      },
    ],
    connectionLabel: (settings) => `Mnemosyne (${settings.endpoint ?? "self-hosted"})`,
  },
  requiresPrivateEndpoint: serenityRequiresPrivateEndpoint,
  classifySettings: classifySerenityConnectionSettings,
  prepare: (settings, credentials, options) =>
    prepareMnemosyneConnection(settings, credentials, undefined, options),
  create: createMnemosyneProvider,
  credentialTarget: mnemosyneTarget,
};

function mnemosyneTarget(settings: Record<string, string>): string {
  const endpoint = settings.endpoint?.trim() ?? "";
  let banks: string[] = [];
  try {
    banks = parseRecallBanks(settings.recallBanks).sort();
  } catch {
    banks = [settings.recallBanks ?? ""];
  }
  try {
    return JSON.stringify([normalizeSerenityEndpoint(endpoint), banks]);
  } catch {
    return JSON.stringify([endpoint, banks]);
  }
}
