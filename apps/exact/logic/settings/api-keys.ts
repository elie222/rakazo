import {
  identityConfirmationProviders,
  isIdentityConfirmationRequired,
} from "@rakazo/contracts/auth";
import { API_KEY_NAME_LIMIT } from "@rakazo/contracts/bot-access";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { ApiError, auth, KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";
import { readAccountSecurity } from "./account.ts";

const LAST_USED = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });
const NO_CONFIRMATION: Result<"createAccountKey">["confirm"] = {
  accountId: "",
  password: false,
  emailCode: false,
  browser: false,
};

function accountRequest(store: Store) {
  const token = store.get(KEPT.token);
  if (!token) throw new Refusal("Sign in again.");
  return { base: serverBase(store), token, space: null };
}

type AccountRequest = ReturnType<typeof accountRequest>;

function sameSession(store: Store, request: AccountRequest) {
  return store.get(KEPT.token) === request.token && serverBase(store) === request.base;
}

function checkSession(store: Store, request: AccountRequest) {
  if (!sameSession(store, request)) {
    throw new Refusal("The account changed. Open Account settings again.");
  }
}

async function confirmAccount(store: Store, request: AccountRequest, accountId: string) {
  const account = await rpc(store, "me", undefined, request);
  checkSession(store, request);
  if (account.userId !== accountId)
    throw new Refusal("The account changed. Open Account settings again.");
}

export const apiKeySources: Pick<
  Sources,
  "accountKeys" | "createAccountKey" | "requestKeyCode" | "revokeAccountKey" | "apiKeysPage"
> = {
  accountKeys: async ([sessionRevision], store) => {
    try {
      const request = accountRequest(store);
      const keys = await rpc(store, "apiKeys/list", undefined, request);
      checkSession(store, request);
      return {
        sessionRevision,
        available: true,
        nameLimit: API_KEY_NAME_LIMIT,
        items: keys.map(({ id, name, start, lastUsedAt }) => ({
          id,
          name: name || "API key",
          prefix: start ? `${start}…` : "",
          usage: lastUsedAt ? `Used ${LAST_USED.format(new Date(lastUsedAt))}` : "Never used",
        })),
      };
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        return { sessionRevision, available: false, nameLimit: API_KEY_NAME_LIMIT, items: [] };
      }
      throw error;
    }
  },

  createAccountKey: async ([name, method, proof, accountId], store) => {
    let key = "";
    let confirm = NO_CONFIRMATION;
    const { error } = await reply(async () => {
      const request = accountRequest(store);
      if (method) {
        await confirmAccount(store, request, accountId);
        await auth(
          store,
          "confirm-identity",
          {
            method: "POST",
            body: method === "code" ? { code: proof.trim() } : { password: proof },
          },
          request,
        );
      }
      checkSession(store, request);
      try {
        const created = await rpc(store, "apiKeys/create", { name: name.trim() }, request);
        if (!sameSession(store, request)) {
          const revoked = await bestEffort(
            "revoke an API key whose session changed before display",
            rpc(store, "apiKeys/revoke", { id: created.id }, request),
          );
          throw new Refusal(
            revoked?.ok
              ? "The account changed. Open Account settings again."
              : "A key was created before the account changed. Sign in to that account to delete it.",
          );
        }
        key = created.key;
      } catch (error) {
        if (!isIdentityConfirmationRequired(error)) throw error;
        const [security, account] = await Promise.all([
          readAccountSecurity(store, request),
          rpc(store, "me", undefined, request),
        ]);
        checkSession(store, request);
        confirm = {
          accountId: account.userId,
          password: security.hasPassword,
          emailCode: !security.hasPassword && security.emailDeletion,
          browser: !security.hasPassword && identityConfirmationProviders(security).length > 0,
        };
        if (!confirm.password && !confirm.emailCode && !confirm.browser)
          throw new Refusal("Could not confirm your identity.");
      }
    });
    return { key, confirm, error };
  },

  requestKeyCode: ([accountId], store) =>
    reply(async () => {
      const request = accountRequest(store);
      await confirmAccount(store, request, accountId);
      await auth(store, "request-identity-code", { method: "POST", body: {} }, request);
    }),

  revokeAccountKey: ([id], store) =>
    reply(async () => {
      await rpc(store, "apiKeys/revoke", { id }, accountRequest(store));
    }),

  apiKeysPage: async ([accountId], store) => {
    let url = "";
    const { error } = await reply(async () => {
      const request = accountRequest(store);
      await confirmAccount(store, request, accountId);
      const page = await rpc(store, "apiKeys/settingsPage", undefined, request);
      checkSession(store, request);
      url = page.url;
    });
    return { url, error };
  },
};
