import type { BotSecretMetadata, SettingsScope } from "@rakazo/contracts";
import type { Store } from "../../app.contract.d.ts";
import { KEPT, serverBase } from "../api/client.ts";

export type VaultItems = ReadonlyMap<string, BotSecretMetadata>;

type VaultList = { items: Map<string, BotSecretMetadata>; ownVault: boolean; reads: number };
let session: { base: string; token: string | null } | undefined;
const lists = new Map<string, VaultList>();

export function vaultTarget(store: Store, spaceId: string) {
  const base = serverBase(store);
  const token = store.get(KEPT.token);
  const space = spaceId || store.get(KEPT.space);
  const scope: SettingsScope = spaceId ? "space" : "account";
  if (session?.base !== base || session.token !== token) {
    session = { base, token };
    lists.clear();
  }
  const key = JSON.stringify([scope, space]);
  let list = lists.get(key);
  if (!list) {
    list = { items: new Map(), ownVault: false, reads: 0 };
    lists.set(key, list);
  }
  return { scope, request: { base, token, space }, list };
}

export type VaultTarget = ReturnType<typeof vaultTarget>;
