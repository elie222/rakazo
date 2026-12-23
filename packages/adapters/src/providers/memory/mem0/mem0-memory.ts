import type { MemoryProviderDefinition } from "../../../memory/memory-provider-descriptor.js";
import {
  MEMORY_SECRET_MIN_LENGTH,
  selfHostedLabel,
} from "../../../memory/memory-provider-descriptor.js";
import {
  classifyLocalServiceSettings,
  localServiceTrust,
  revalidateLocalServiceSettings,
} from "../../../network/local-service-endpoint.js";
import { createMem0Provider, prepareMem0Connection } from "./mem0-memory-provider.js";

export const mem0Memory: MemoryProviderDefinition = {
  settings: {
    displayName: "Mem0 OSS",
    fields: [
      { key: "baseUrl", kind: "url", label: "Base URL", required: true, scopesSecrets: true },
      {
        key: "apiKey",
        kind: "secret",
        label: "API key",
        required: false,
        minLength: MEMORY_SECRET_MIN_LENGTH,
        maxLength: 4096,
      },
    ],
    connectionLabel: selfHostedLabel,
  },
  requiresPrivateEndpoint: (settings) => localServiceTrust(settings) === "private",
  classifySettings: (settings) => classifyLocalServiceSettings({ ...settings, mode: "local" }),
  revalidate: (settings) => revalidateLocalServiceSettings({ ...settings, mode: "local" }),
  prepare: prepareMem0Connection,
  create: createMem0Provider,
  credentialTarget: ({ baseUrl }) => baseUrl?.trim().replace(/\/+$/, "") ?? "",
};
