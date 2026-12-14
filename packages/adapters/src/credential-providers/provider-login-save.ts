import { randomBytes } from "node:crypto";
import type { LoginField } from "@autobots/contracts";
import { encodeExternalLoginReference, ProviderItemId } from "@autobots/contracts";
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
 * Where a bot's new logins go: the first of the person's paired providers that takes new logins,
 * or undefined when none does and they go to the vault.
 */
export async function providerLoginSaver(
  deps: ProviderStoreDeps,
  run: { id: string; userId: string; botId: string },
  signal: AbortSignal,
): Promise<SaveProviderLogin | undefined> {
  const origins = credentialProviderOriginsFor(run.userId);
  if (!origins.length) return undefined;
  for (const connection of await listConnections(deps, run.userId)) {
    const key = connectionKey(connection);
    if (!key || !origins.includes(connection.origin)) continue;
    if (!(await loadCatalog(deps, run.userId, connection))?.saves) continue;
    const pairing = {
      connectionId: connection.id,
      userId: run.userId,
      origin: connection.origin,
      key,
    };
    return async ({ origin, title, fields }) => {
      const requestId = randomBytes(16).toString("base64url");
      const opened = await callCredentialProvider(
        pairing,
        {
          method: "POST",
          path: "/v1/save",
          body: (nonce) =>
            JSON.stringify({
              botId: run.botId,
              login: sealSaveLogin(
                key,
                { connectionId: connection.id, origin, requestId, nonce },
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
      const answer = SaveAnswer.safeParse(JSON.parse(opened ?? "null"));
      if (!answer.success || answer.data.requestId !== requestId)
        throw new CredentialProviderError("invalid");
      return encodeExternalLoginReference({
        v: 1,
        connection: connection.id,
        item: answer.data.itemId,
        fields: fields.map(({ label, hidden }) => ({ label, hidden })),
        ...(answer.data.code && { code: true }),
      });
    };
  }
  return undefined;
}
