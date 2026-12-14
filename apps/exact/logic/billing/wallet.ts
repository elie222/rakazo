import type { PaymentWalletStatus } from "@rakazo/contracts";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";
import { keptProfile } from "../auth/session.ts";

function signInUrl(address: string): string {
  const url = new URL(address);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Refusal("Could not open wallet sign-in.");
  return url.href;
}

type WalletScope = Result<"readWallet">["scope"];

function describe(status: PaymentWalletStatus, scope: WalletScope): Result<"readWallet"> {
  return {
    scope,
    status: status.status,
    code: status.status === "connecting" ? status.userCode : "",
    expiresAt: status.status === "connecting" ? Date.parse(status.expiresAt) : 0,
  };
}

function walletAccount(store: Store, scope: WalletScope) {
  const token = store.get(KEPT.token);
  const profile = keptProfile(store);
  if (
    !token ||
    serverBase(store) !== scope.server ||
    profile.email !== scope.email ||
    profile.walletProviderId !== scope.providerId
  )
    throw new Refusal("Your sign-in changed. Try again.");
  return { base: scope.server, token, space: null };
}

export const walletSources: Pick<Sources, "readWallet" | "changeWallet"> = {
  readWallet: async ([scope], store) => {
    const options = walletAccount(store, scope);
    const status = await rpc(store, "paymentWallet/status", undefined, options);
    if (walletAccount(store, scope).token !== options.token)
      throw new Refusal("Your sign-in changed. Try again.");
    return describe(status, scope);
  },
  changeWallet: async ([scope, action], store) => {
    let url = "";
    const { error } = await reply(async () => {
      if (action !== "connect" && action !== "disconnect" && action !== "status")
        throw new Refusal("Could not update wallet.");
      const options = walletAccount(store, scope);
      const status = await rpc(store, `paymentWallet/${action}`, undefined, options);
      if (walletAccount(store, scope).token !== options.token)
        throw new Refusal("Your sign-in changed. Try again.");
      if (status.status === "connecting") url = signInUrl(status.verificationUrl);
    });
    return { error, url, scope };
  },
};
