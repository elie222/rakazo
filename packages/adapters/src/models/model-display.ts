import { ModelCredentialSchema, ModelSettingsSchema } from "@rakazo/contracts";
import { readJsonColumn } from "@rakazo/db";
import * as z from "zod";
import { credentialDigest } from "../secrets/credential-digest.js";
import { isSealedSecret } from "../secrets/secrets.js";
import { compatibleEndpointPreset } from "./endpoints/openai-compatible-url.js";
import type { StoredModelSecret } from "./model-secret.js";

// Only allow fields the picker already returns. Never copy a credential object to JSON.
const common = ModelCredentialSchema.pick({
  hasKey: true,
  contextWindow: true,
  cacheCapabilities: true,
  maxTokens: true,
}).extend({ version: z.string(), models: z.record(z.string(), ModelSettingsSchema).optional() });

const displaySchema = z.discriminatedUnion("kind", [
  common.extend({
    kind: z.literal("api_key"),
    accountId: z.string().optional(),
    gatewayId: z.string().optional(),
    projectId: z.string().optional(),
    region: z.string().optional(),
    zeroDataRetention: z.literal(true).optional(),
  }),
  common.extend({
    kind: z.literal("openai_compatible"),
    baseUrl: z.string(),
    ...ModelCredentialSchema.pick({
      apiProtocol: true,
      headerNames: true,
      reasoning: true,
      thinkingLevel: true,
      enabledModelIds: true,
      visionModelIds: true,
      maxImagesPerPrompt: true,
    }).shape,
    listedModels: z.record(z.string(), ModelSettingsSchema).optional(),
  }),
]);

export type ModelDisplay = z.infer<typeof displaySchema>;

export function modelDisplay(
  secret: StoredModelSecret,
  ciphertext: string,
): ModelDisplay | undefined {
  // A remote reference can keep its identity when the value rotates.
  if (!isSealedSecret(ciphertext)) return undefined;
  if (secret.kind === "api_key")
    return displaySchema.parse({
      ...secret,
      version: credentialDigest(ciphertext),
      hasKey: Boolean(secret.key.trim()),
    });
  // Custom URLs can contain private routing information. Keep them encrypted.
  if (
    secret.kind !== "openai_compatible" ||
    compatibleEndpointPreset(secret.baseUrl)?.baseUrl !== secret.baseUrl
  )
    return undefined;
  return displaySchema.parse({
    ...secret,
    version: credentialDigest(ciphertext),
    hasKey: Boolean(secret.apiKey?.trim()),
    headerNames: secret.headers && Object.keys(secret.headers),
  });
}

export function readModelDisplay(row: { id: string; ciphertext: string; modelDisplay: unknown }) {
  if (!row.modelDisplay || !isSealedSecret(row.ciphertext)) return null;
  const display = readJsonColumn(
    displaySchema.nullable(),
    row.modelDisplay,
    { table: "secrets", column: "modelDisplay", id: row.id },
    { fallback: null },
  );
  return display?.version === credentialDigest(row.ciphertext) ? display : null;
}
