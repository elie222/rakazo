import {
  assertModelProviderAllowed,
  compatibleEndpointPreset,
  enabledOpenAiCompatibleModelIds,
  loadModelSecret,
  probeOpenAiCompatibleModels,
  readModelCredential,
  storedOpenAiCompatibleProbeHeaders,
  storedOpenAiCompatibleProbeKey,
  testCompatibleModel,
} from "@rakazo/adapters";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { findModelCredential, findModelCredentialById } from "@rakazo/db";
import { enforceModelProbeRateLimit } from "../auth/shared-rate-limit.js";
import { mayUsePrivateEndpoint } from "../integrations/mcp-servers.js";
import {
  ModelConnectionNotFoundError,
  probeRefusal,
  secretStoreOutage,
  UnknownConnectionModelError,
} from "../models/model-connection-errors.js";
import { requirePersonalModels } from "../models/model-credentials.js";
import type { RouterContext } from "./context.js";

export function compatibleModelRoutes({ deps, authed }: RouterContext) {
  return {
    probeOpenAiCompatible: authed.models.probeOpenAiCompatible.handler(
      async ({ context, input }) => {
        await requirePersonalModels(deps, context.actor);
        await enforceModelProbeRateLimit(
          deps.prisma,
          context.actor.userId,
          "models/probeOpenAiCompatible",
        );
        assertModelProviderAllowed(OPENAI_COMPATIBLE_PROVIDER_ID);
        const preset = compatibleEndpointPreset(input.baseUrl);
        let apiKey = input.apiKey;
        let headers = input.headers;
        if (!preset?.publicModels && (!apiKey?.trim() || headers === undefined)) {
          try {
            const preferred = await findModelCredential(
              deps.prisma,
              context.actor,
              OPENAI_COMPATIBLE_PROVIDER_ID,
            );
            const credentials = await deps.prisma.userModelCredential.findMany({
              where: { userId: context.actor.userId, provider: OPENAI_COMPATIBLE_PROVIDER_ID },
              orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
            });
            const candidates = input.credentialId
              ? credentials.filter((credential) => credential.id === input.credentialId)
              : preferred
                ? [preferred, ...credentials.filter((credential) => credential.id !== preferred.id)]
                : credentials;
            const secrets = await deps.prisma.secret.findMany({
              where: {
                id: { in: candidates.map((credential) => credential.secretId) },
                userId: context.actor.userId,
                spaceId: null,
              },
              select: { id: true, ciphertext: true },
            });
            const ciphertexts = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
            for (const credential of candidates) {
              const ciphertext = ciphertexts.get(credential.secretId);
              if (!ciphertext) continue;
              try {
                const plaintext = await readModelCredential(
                  deps.secrets,
                  ciphertext,
                  credential.secretId,
                  "probe",
                );
                const savedKey = storedOpenAiCompatibleProbeKey(input.baseUrl, plaintext);
                const savedHeaders = storedOpenAiCompatibleProbeHeaders(input.baseUrl, plaintext);
                if (!savedKey && savedHeaders === undefined) continue;
                // A saved key and its routing headers are one credential. Explicit
                // replacements may override either field, but never borrow from another row.
                if (!apiKey?.trim()) apiKey = savedKey;
                headers ??= savedHeaders;
                break;
              } catch {
                // An unreadable secret must not prevent trying the remaining credentials.
              }
            }
          } catch {
            // An unavailable saved key must not prevent a keyless probe.
          }
        }
        try {
          const modelLabels: Record<string, string> = Object.create(null);
          const models = await probeOpenAiCompatibleModels(
            { ...input, apiKey, headers },
            preset ? deps.modelConnectionFetch : undefined,
            context.signal,
            {
              allowPrivate: mayUsePrivateEndpoint(deps),
              catalogProbe: preset !== undefined,
              onLabel: (id, name) => {
                modelLabels[id] = name;
              },
            },
          );
          return Object.keys(modelLabels).length ? { models, modelLabels } : { models };
        } catch (error) {
          throw probeRefusal(error, { apiKey, headers });
        }
      },
    ),
    testCompatibleModel: authed.models.testCompatibleModel.handler(async ({ context, input }) => {
      await requirePersonalModels(deps, context.actor);
      await enforceModelProbeRateLimit(
        deps.prisma,
        context.actor.userId,
        "models/testCompatibleModel",
      );
      assertModelProviderAllowed(OPENAI_COMPATIBLE_PROVIDER_ID);
      const credential = await findModelCredentialById(
        deps.prisma,
        context.actor,
        input.credentialId,
        OPENAI_COMPATIBLE_PROVIDER_ID,
      );
      if (!credential) throw new ModelConnectionNotFoundError();
      const secret = await loadModelSecret(
        deps.prisma,
        deps.secrets,
        context.actor.userId,
        credential.secretId,
      ).catch((error: unknown) => {
        throw secretStoreOutage(error);
      });
      if (
        secret?.kind !== "openai_compatible" ||
        !enabledOpenAiCompatibleModelIds(secret, credential.defaultModel).includes(input.modelId)
      )
        throw new UnknownConnectionModelError();
      return testCompatibleModel(secret, input.modelId, {
        preference: { modelId: credential.defaultModel, thinkingLevel: credential.thinkingLevel },
        allowPrivateEndpoint: mayUsePrivateEndpoint(deps),
        signal: context.signal,
        fetch: deps.modelConnectionFetch,
      });
    }),
  };
}
