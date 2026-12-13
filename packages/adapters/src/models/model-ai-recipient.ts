import type { SecretStore } from "@rakazo/adapter-kit";
import type { AiRecipient } from "@rakazo/contracts";
import {
  AI_DISCLOSURE_VERSION,
  creditOfferingFromConnectionId,
  modelRoleConnectionId,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { findModelCredential, findModelCredentialById } from "@rakazo/db";
import { aiRecipient } from "./ai-consent.js";
import { readModelCredential } from "./model-credential-read.js";
import {
  ORGANIZATION_MODEL_CONNECTION_PREFIX,
  selectedOrganizationModelConnection,
} from "./model-roles.js";
import { parseModelSecret } from "./model-secret.js";
import { findConnectedModelCredential } from "./model-selection.js";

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

/** The recipients this member declined in the Space; helpers and backups never use them. */
export async function declinedAiRecipientKeys(prisma: PrismaClient, scope: Scope) {
  const rows = await prisma.aiDataDecline.findMany({
    where: { userId: scope.userId, spaceId: scope.spaceId, version: AI_DISCLOSURE_VERSION },
    select: { recipientKey: true },
  });
  return new Set(rows.map((row) => row.recipientKey));
}

type RestoredModel = { provider: string; baseUrl?: string; connectionId?: string };

/** Saved personal models can receive this turn after it resumes. */
export async function restoredModelsIncludeDeclinedRecipient(
  prisma: PrismaClient,
  scope: Scope,
  restored: { main: RestoredModel; computer?: RestoredModel },
): Promise<boolean> {
  const models = restored.computer ? [restored.main, restored.computer] : [restored.main];
  const namedModels = models.filter(
    ({ connectionId }) =>
      connectionId &&
      !connectionId.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX) &&
      !creditOfferingFromConnectionId(connectionId),
  );
  if (!namedModels.length) return false;

  const declined = await declinedAiRecipientKeys(prisma, scope);
  return namedModels.some(({ provider, baseUrl }) => {
    const recipient = aiRecipient({ provider, baseUrl, use: "model" });
    return recipient !== null && declined.has(recipient.key);
  });
}

/** Leaves out the models whose recipient this member declined in the Space. */
export async function withoutDeclinedModels<
  T extends {
    provider: string;
    modelId: string;
    credentialId?: string | null;
    creditOfferingId?: string | null;
  },
>(deps: Deps, scope: Scope, choices: T[]): Promise<T[]> {
  if (!choices.length) return choices;
  const declined = await declinedAiRecipientKeys(deps.prisma, scope);
  if (!declined.size) return choices;
  const kept = await Promise.all(
    choices.map(async (choice) => {
      const connectionId = modelRoleConnectionId(choice);
      // The connection the consent check showed, and the one a run resolves, can differ.
      const credentials = creditOfferingFromConnectionId(connectionId)
        ? [null]
        : [
            choice.credentialId
              ? await findModelCredentialById(deps.prisma, scope, choice.credentialId)
              : await findModelCredential(deps.prisma, scope, choice.provider, choice.modelId),
            await findConnectedModelCredential(
              deps.prisma,
              deps.secretStore,
              scope,
              choice.provider,
              choice.modelId,
              { credentialId: choice.credentialId },
            ),
          ];
      for (const credential of credentials) {
        const recipient = await modelAiRecipient(deps, scope, {
          provider: choice.provider,
          id: choice.modelId,
          credential,
          connectionId,
        });
        if (recipient && declined.has(recipient.key)) return null;
      }
      return choice;
    }),
  );
  return kept.filter((choice) => choice !== null);
}
