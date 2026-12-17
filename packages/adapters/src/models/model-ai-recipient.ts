import type { SecretStore } from "@rakazo/adapter-kit";
import type { AiRecipient } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { aiRecipient } from "./ai-consent.js";
import { readModelCredential } from "./model-credential-read.js";
import {
  ORGANIZATION_MODEL_CONNECTION_PREFIX,
  selectedOrganizationModelConnection,
} from "./model-roles.js";
import { parseModelSecret } from "./model-secret.js";

type Deps = { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> };
type Scope = { userId: string; spaceId: string };

function baseUrlOf(plaintext: string) {
  const secret = parseModelSecret(plaintext);
  return secret.kind === "openai_compatible" && URL.canParse(secret.baseUrl)
    ? secret.baseUrl
    : undefined;
}

/**
 * Who receives a model's requests, keyed as the consent check keys it: a custom endpoint by its
 * own origin. Null when the organization connection it names is no longer this member's.
 */
export async function modelAiRecipient(
  deps: Deps,
  scope: Scope,
  model: {
    provider: string;
    id: string | null;
    credential?: { secretId: string } | null;
    connectionId?: string | null;
  },
): Promise<Omit<AiRecipient, "allowed"> | null> {
  let baseUrl: string | undefined;
  if (model.id && model.connectionId?.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX)) {
    const row = await selectedOrganizationModelConnection(
      deps.prisma,
      scope,
      model.connectionId,
      model.provider,
      model.id,
    );
    if (!row) return null;
    baseUrl = await readBaseUrl(() =>
      readModelCredential(deps.secretStore, row.ciphertext, row.secretId, "selection"),
    );
  }
  if (model.credential) {
    const { secretId } = model.credential;
    const secret = await deps.prisma.secret.findFirst({
      where: { id: secretId, userId: scope.userId, spaceId: null },
      select: { ciphertext: true },
    });
    if (secret)
      baseUrl = await readBaseUrl(() =>
        readModelCredential(deps.secretStore, secret.ciphertext, secretId, "selection"),
      );
  }
  return aiRecipient({ provider: model.provider, baseUrl, use: "model" });
}

async function readBaseUrl(load: () => Promise<string>) {
  try {
    return baseUrlOf(await load());
  } catch {
    // Unreadable credentials still disclose by provider; the base URL is unknown.
    return undefined;
  }
}
