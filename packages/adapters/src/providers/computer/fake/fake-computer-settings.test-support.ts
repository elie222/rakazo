import type { SettingsComputerProvider } from "../../../computers/computer-provider-descriptor.js";

export const computerProviderRegistry: readonly SettingsComputerProvider[] = [
  {
    id: "desktop",
    displayName: "Test desktop",
    capabilities: { perAccount: true, signIn: false },
    fields: [
      { key: "desktopId", label: "Desktop ID", kind: "text", required: true },
      { key: "endUserId", label: "End user ID", kind: "text", required: true },
      { key: "regionId", label: "Region", kind: "text", required: false },
      { key: "accessKeyId", label: "Access key ID", kind: "secret", required: true },
      { key: "accessKeySecret", label: "Access key secret", kind: "secret", required: true },
      {
        key: "mcpUrl",
        label: "Gateway URL",
        kind: "url",
        required: true,
        validation: "public-https",
      },
      {
        key: "mcpToken",
        label: "Gateway token",
        kind: "secret",
        required: true,
        destination: "mcpUrl",
      },
    ],
    verify(values) {
      for (const field of this.fields) {
        if (field.required && !values[field.key]?.trim()) throw new Error("Missing setting");
      }
      // Core tests inject provider creation; this descriptor only validates saved settings.
      return {};
    },
    signedInOptions: (accessToken) => ({ accessToken }),
  },
  {
    id: "test-cloud",
    displayName: "Test cloud",
    capabilities: { perAccount: false, signIn: false },
    fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true }],
    verify(values) {
      if (!values.apiKey) throw new Error("Missing API key");
      return {};
    },
    signedInOptions: (accessToken) => ({ accessToken }),
  },
  {
    id: "test-sign-in",
    displayName: "Test sign-in",
    capabilities: { perAccount: true, signIn: false },
    fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true }],
    signIn: {
      authorizeUrl: "https://sign-in.example.com/authorize",
      tokenUrl: "https://sign-in.example.com/token",
      revokeUrl: "https://sign-in.example.com/revoke",
      scopes: ["computers"],
      clientId: "boatOAuthClientId",
      credential: "boatApiKey",
    },
    verify(values) {
      if (!values.apiKey) throw new Error("Missing API key");
      return {};
    },
    signedInOptions: (accessToken) => ({ accessToken }),
  },
];
export function computerProviderDescriptor(id: string) {
  const descriptor = computerProviderRegistry.find((entry) => entry.id === id);
  if (!descriptor) throw new Error("Unknown computer provider");
  return descriptor;
}
export function computerProviderDescriptors(
  perAccount = false,
  signIn: (id: string) => boolean = () => false,
) {
  return computerProviderRegistry
    .filter((entry) => !perAccount || entry.capabilities.perAccount)
    .map(({ id, displayName, capabilities, fields }) => ({
      id,
      displayName,
      capabilities: {
        ...capabilities,
        signIn: perAccount && capabilities.perAccount && signIn(id),
      },
      fields,
    }));
}
