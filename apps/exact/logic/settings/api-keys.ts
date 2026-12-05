import { isIdentityConfirmationRequired } from "@rakazo/contracts/auth";
import { API_KEY_NAME_LIMIT } from "@rakazo/contracts/bot-access";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rpc } from "../api/client.ts";
import { identityConfirmationMethods, readAccountSecurity } from "./account.ts";
import {
  accountScope,
  checkSession,
  confirmAccount,
  confirmAccountIdentity,
  sameSession,
} from "./account-identity.ts";

const LAST_USED = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });
const NO_CONFIRMATION: Result<"createAccountKey">["confirm"] = {
  accountId: "",
  password: false,
  emailCode: false,
  browser: false,
};

export const apiKeySources: Pick<
  Sources,
  "accountKeys" | "createAccountKey" | "revokeAccountKey" | "apiKeysPage"
> = {
  accountKeys: async ([sessionRevision], store) => {
    try {
      const request = accountScope(store);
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
      const request = accountScope(store);
      if (method) await confirmAccountIdentity(store, request, accountId, method, proof);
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
        const { password, emailCode, signIn } = identityConfirmationMethods(security);
        confirm = { accountId: account.userId, password, emailCode, browser: signIn };
        if (!confirm.password && !confirm.emailCode && !confirm.browser)
          throw new Refusal("Could not confirm your identity.");
      }
    });
    return { key, confirm, error };
  },

  revokeAccountKey: ([id], store) =>
    reply(async () => {
      await rpc(store, "apiKeys/revoke", { id }, accountScope(store));
    }),

  apiKeysPage: async ([accountId], store) => {
    let url = "";
    const { error } = await reply(async () => {
      const request = accountScope(store);
      await confirmAccount(store, request, accountId);
      const page = await rpc(store, "apiKeys/settingsPage", undefined, request);
      checkSession(store, request);
      url = page.url;
    });
    return { url, error };
  },
};
