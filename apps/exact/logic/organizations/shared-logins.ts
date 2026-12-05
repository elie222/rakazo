import { safeOrganizationSignInProblem } from "@rakazo/contracts/organization-vault-problems";
import type { Sources } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rpc } from "../api/client.ts";
import { organizationRequest } from "./scope.ts";

// The protected browser on the server allows 100 seconds for a sign-in.
const SIGN_IN_TIMEOUT_MS = 105_000;

export const organizationVaultSources: Pick<
  Sources,
  | "sharedLogins"
  | "createSharedLogin"
  | "saveSharedLoginAccess"
  | "signInSharedLogin"
  | "removeSharedLogin"
> = {
  sharedLogins: async ([scope], store) => {
    if (!scope.spaceId)
      return { scope, loaded: false, signInAvailable: false, agents: [], logins: [] };
    const settings = await rpc(
      store,
      "organizations/vault/settings",
      undefined,
      organizationRequest(store, scope),
    );
    return { scope, loaded: true, ...settings };
  },
  createSharedLogin: async ([scope, name, origin], store) => {
    let loginId = "";
    const result = await reply(async () => {
      const login = await rpc(
        store,
        "organizations/vault/create",
        { name, origin, botIds: [] },
        organizationRequest(store, scope),
      );
      loginId = login.id;
    });
    return { ...result, scope, loginId };
  },
  saveSharedLoginAccess: async ([scope, loginId, botIds, expectedBotIds], store) => {
    const result = await reply(async () => {
      await rpc(
        store,
        "organizations/vault/setAgents",
        { loginId, botIds, expectedBotIds },
        organizationRequest(store, scope),
      );
    });
    return { ...result, scope, loginId };
  },
  signInSharedLogin: async ([scope, loginId, draft], store) => {
    const result = await reply(async () => {
      const request = organizationRequest(store, scope);
      try {
        await rpc(
          store,
          "organizations/vault/signIn",
          { loginId, ...draft },
          { ...request, timeout: SIGN_IN_TIMEOUT_MS },
        );
      } catch (error) {
        if (error instanceof ApiError && error.code !== "UNREACHABLE") {
          if (error.status === 401) throw new Refusal("Sign in again before saving the session.");
          if (error.status === 403)
            throw new Refusal("You no longer have access to this shared login.");
          throw new Refusal(safeOrganizationSignInProblem(error.message));
        }
        throw error;
      }
    });
    return { ...result, scope, loginId };
  },
  removeSharedLogin: async ([scope, loginId, removeLogin], store) => {
    const result = await reply(async () => {
      await rpc(
        store,
        removeLogin ? "organizations/vault/remove" : "organizations/vault/revokeSession",
        { loginId },
        organizationRequest(store, scope),
      );
    });
    return { ...result, scope, loginId: removeLogin ? "" : loginId };
  },
};
