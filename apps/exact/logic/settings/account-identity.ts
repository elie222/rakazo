import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { auth, KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";

export const NO_ACCOUNT_CONFIRMATION: Result<"createAccountKey">["confirm"] = {
  accountId: "",
  password: false,
  emailCode: false,
  browser: false,
};

export function accountScope(store: Store) {
  const token = store.get(KEPT.token);
  if (!token) throw new Refusal("Sign in again.");
  return { base: serverBase(store), token, space: null };
}

type AccountScope = ReturnType<typeof accountScope>;

export function sameSession(store: Store, request: AccountScope) {
  return store.get(KEPT.token) === request.token && serverBase(store) === request.base;
}

export function checkSession(store: Store, request: AccountScope) {
  if (!sameSession(store, request)) {
    throw new Refusal("The account changed. Open Account settings again.");
  }
}

export async function confirmAccount(store: Store, request: AccountScope, accountId: string) {
  const account = await rpc(store, "me", undefined, request);
  checkSession(store, request);
  if (account.userId !== accountId)
    throw new Refusal("The account changed. Open Account settings again.");
}

export async function confirmAccountIdentity(
  store: Store,
  request: AccountScope,
  accountId: string,
  method: string,
  proof: string,
) {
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
  checkSession(store, request);
}

export const requestAccountIdentityCode: Sources["requestAccountIdentityCode"] = (
  [accountId],
  store,
) =>
  reply(async () => {
    const request = accountScope(store);
    await confirmAccount(store, request, accountId);
    await auth(store, "request-identity-code", { method: "POST", body: {} }, request);
    checkSession(store, request);
  });
