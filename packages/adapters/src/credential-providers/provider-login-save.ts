import { randomBytes } from "node:crypto";
import type { LoginField } from "@rakazo/contracts";
import { encodeExternalLoginReference, ProviderItemId } from "@rakazo/contracts";
import { z } from "zod";
import type { ProviderStoreDeps } from "./credential-provider-store.js";
import { connectionKey, listConnections, loadCatalog } from "./credential-provider-store.js";
import {
  CredentialProviderError,
  callCredentialProvider,
  credentialProviderOriginsFor,
  sealSaveLogin,
} from "./external-credentials.js";

/** A new login to keep in the person's password manager instead of the vault. */
export type NewProviderLogin = { origin: string; title: string; fields: LoginField[] };

/** Saves the login with the provider and returns the vault value that points at it. */
export type SaveProviderLogin = (login: NewProviderLogin) => Promise<string>;

const SaveAnswer = z.object({
  itemId: ProviderItemId,
  requestId: z.string(),
  code: z.literal(true).optional(),
});

/**
 * Where a bot's new logins go: tries each of the person's paired providers that takes new logins in
 * order, moving to the next only on an explicit refusal (403) so a save that may have landed is
 * never duplicated. Returns undefined when no paired provider takes new logins.
 */
export async function providerLoginSaver(
  deps: ProviderStoreDeps,
  run: { id: string; userId: string; botId: string },
  signal: AbortSignal,
): Promise<SaveProviderLogin | undefined> {
  const origins = credentialProviderOriginsFor(run.userId);
  if (!origins.length) return undefined;
  const pairings: Array<{ connectionId: string; userId: string; origin: string; key: Buffer }> = [];
  for (const connection of await listConnections(deps, run.userId)) {
    const key = connectionKey(connection);
    if (!key || !origins.includes(connection.origin)) continue;
    if (!(await loadCatalog(deps, run.userId, connection))?.saves) continue;
    pairings.push({
      connectionId: connection.id,
      userId: run.userId,
      origin: connection.origin,
      key,
    });
  }
  if (!pairings.length) return undefined;
  return async ({ origin, title, fields }) => {
    let lastRefusal: CredentialProviderError | undefined;
    for (const pairing of pairings) {
      const requestId = randomBytes(16).toString("base64url");
      let opened: string | undefined;
      try {
        opened = await callCredentialProvider(
          pairing,
          {
            method: "POST",
            path: "/v1/save",
            body: (nonce) =>
              JSON.stringify({
                botId: run.botId,
                login: sealSaveLogin(
                  pairing.key,
                  { connectionId: pairing.connectionId, origin, requestId, nonce },
                  JSON.stringify({ fields, title }),
                ),
                origin,
                requestId,
                runId: run.id,
                userId: run.userId,
              }),
            payload: { kind: "save", itemId: "", origin },
          },
          { signal },
        );
      } catch (error) {
        if (error instanceof CredentialProviderError && error.reason === "refused") {
          lastRefusal = error;
          continue;
        }
        throw error;
      }
      const answer = SaveAnswer.safeParse(JSON.parse(opened ?? "null"));
      if (!answer.success || answer.data.requestId !== requestId)
        throw new CredentialProviderError("invalid");
      return encodeExternalLoginReference({
        v: 1,
        connection: pairing.connectionId,
        item: answer.data.itemId,
        fields: fields.map(({ label, hidden }) => ({ label, hidden })),
        ...(answer.data.code && { code: true }),
      });
    }
    throw lastRefusal ?? new CredentialProviderError("refused");
  };
}
