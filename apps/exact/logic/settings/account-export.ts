import { isIdentityConfirmationRequired } from "@rakazo/contracts/auth";
import type { Result, Sources } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rpc } from "../api/client.ts";
import { identityConfirmationMethods, readAccountSecurity } from "./account.ts";
import { accountScope, checkSession, confirmAccountIdentity } from "./account-identity.ts";

const NO_CONFIRMATION: Result<"prepareAccountExport">["confirm"] = {
  accountId: "",
  password: false,
  emailCode: false,
  browser: false,
};

export const accountExportSources: Pick<Sources, "prepareAccountExport"> = {
  prepareAccountExport: async ([method, proof, accountId], store) => {
    let url = "";
    let download = false;
    let confirm = NO_CONFIRMATION;
    const { error } = await reply(async () => {
      const request = accountScope(store);
      if (method) await confirmAccountIdentity(store, request, accountId, method, proof);
      try {
        const { token } = await rpc(store, "export/accountToken", undefined, request);
        checkSession(store, request);
        if (!token) throw new Refusal("Could not prepare the account export.");
        const address = new URL("/api/account/export", request.base);
        address.searchParams.set("token", token);
        url = address.href;
        download = true;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          const page = await rpc(store, "export/accountPage", undefined, request);
          checkSession(store, request);
          url = page.url;
          return;
        }
        if (!isIdentityConfirmationRequired(error)) throw error;
        const [security, account] = await Promise.all([
          readAccountSecurity(store, request),
          rpc(store, "me", undefined, request),
        ]);
        checkSession(store, request);
        const { password, emailCode, signIn } = identityConfirmationMethods(security);
        confirm = { accountId: account.userId, password, emailCode, browser: signIn };
        if (!password && !emailCode && !signIn)
          throw new Refusal("Could not confirm your identity.");
      }
    });
    return { url, download, confirm, error };
  },
};
