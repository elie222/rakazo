import type { SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { ModelCredentialSchema, ModelSettingsSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { Prisma, readJsonColumn } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import * as z from "zod";
import { credentialDigest } from "../secrets/credential-digest.js";
import { isSealedSecret } from "../secrets/secrets.js";
import { ListedModelDetailsSchema } from "./endpoints/listed-model-details.js";
import { compatibleEndpointPreset } from "./endpoints/openai-compatible-url.js";
import { readModelCredential } from "./model-credential-read.js";
import type { StoredModelSecret } from "./model-secret.js";
import { parseModelSecret } from "./model-secret.js";

// Only allow fields the picker already returns. Never copy a credential object to JSON.
const common = ModelCredentialSchema.pick({
  hasKey: true,
  contextWindow: true,
  cacheCapabilities: true,
  maxTokens: true,
  responseTimeoutMinutes: true,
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
    listedModels: z.record(z.string(), ListedModelDetailsSchema).optional(),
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

type DisplayRow = { id: string; ciphertext: string; modelDisplay: Prisma.JsonValue };

function readModelDisplay(row: DisplayRow) {
  if (!row.modelDisplay || !isSealedSecret(row.ciphertext)) return null;
  const display = readJsonColumn(
    displaySchema.nullable(),
    row.modelDisplay,
    { table: "secrets", column: "modelDisplay", id: row.id },
    { fallback: null },
  );
  return display?.version === credentialDigest(row.ciphertext) ? display : null;
}

/** Only display reads can reuse and repair the projection. Runtime selection verifies the key. */
export async function loadModelDetails(
  prisma: Pick<PrismaClient, "secret">,
  store: Pick<SecretStore, "load">,
  userId: string,
  row: DisplayRow,
  purpose: "settings" | "catalog" | "selection",
): Promise<ModelDisplay | StoredModelSecret | undefined> {
  const display = purpose !== "selection" && readModelDisplay(row);
  if (display) return display;
  let parsed: StoredModelSecret;
  try {
    parsed = parseModelSecret(await readModelCredential(store, row.ciphertext, row.id, purpose));
  } catch (error) {
    if (error instanceof SecretStoreUnavailableError) throw error;
    return undefined;
  }
  if (purpose === "selection") return parsed;
  const metadata = modelDisplay(parsed, row.ciphertext);
  if (!metadata) return parsed;
  // A concurrent replacement, settings save or repair wins.
  await bestEffort(
    "Save model display settings",
    prisma.secret.updateMany({
      where: {
        id: row.id,
        userId,
        spaceId: null,
        ciphertext: row.ciphertext,
        modelDisplay: { equals: row.modelDisplay ?? Prisma.AnyNull },
      },
      data: { modelDisplay: metadata },
    }),
  );
  return metadata;
}
