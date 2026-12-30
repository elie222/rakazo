import { useEffect, useSyncExternalStore } from "react";
import { createDeviceBooleanPreference } from "../composer/device-boolean-preference";
import { createDevicePreference } from "./device-preference";

export const allAccounts = createDeviceBooleanPreference("rakazo.inbox.all-accounts", false);

export function accountKey(account: { apiBase: string; userId: string }): string {
  return JSON.stringify([account.apiBase, account.userId]);
}

function parseStringList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item && !seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }
    return result;
  } catch {
    return [];
  }
}

export const accountOrder = createDevicePreference<readonly string[]>({
  key: "rakazo.inbox.account-order",
  initialValue: [],
  parse: parseStringList,
  serialize: (keys) => (keys.length ? JSON.stringify(keys) : null),
});

export const collapsedAccounts = createDevicePreference<ReadonlySet<string>>({
  key: "rakazo.inbox.collapsed-accounts",
  initialValue: new Set<string>(),
  parse: (raw) => new Set(parseStringList(raw)),
  serialize: (keys) => (keys.size ? JSON.stringify([...keys]) : null),
});

/** Orders accounts by the saved device order, appending any newly added accounts at the end. */
export function orderAccounts<T extends { key: string }>(
  accounts: readonly T[],
  savedOrder: readonly string[],
): T[] {
  if (!savedOrder.length) return [...accounts];
  const byKey = new Map(accounts.map((account) => [account.key, account]));
  const ordered: T[] = [];
  for (const key of savedOrder) {
    const match = byKey.get(key);
    if (match) {
      ordered.push(match);
      byKey.delete(key);
    }
  }
  for (const remaining of byKey.values()) ordered.push(remaining);
  return ordered;
}

/** Moves `key` one slot up (-1) or down (+1) in `currentKeys`, or returns null if at the edge. */
export function moveAccountInOrder(
  currentKeys: readonly string[],
  key: string,
  direction: -1 | 1,
): string[] | null {
  const index = currentKeys.indexOf(key);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= currentKeys.length) return null;
  const next = [...currentKeys];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export async function moveAccount(
  defaultKeys: readonly string[],
  key: string,
  direction: -1 | 1,
): Promise<readonly string[] | null> {
  await accountOrder.load();
  const currentKeys = orderAccounts(
    defaultKeys.map((entryKey) => ({ key: entryKey })),
    accountOrder.get(),
  ).map((entry) => entry.key);
  const next = moveAccountInOrder(currentKeys, key, direction);
  return next ? accountOrder.set(next) : null;
}

export async function toggleCollapsedAccount(key: string): Promise<ReadonlySet<string>> {
  await collapsedAccounts.load();
  const next = new Set(collapsedAccounts.get());
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return collapsedAccounts.set(next);
}

/** Preloads all multi-account inbox preferences during startup to avoid a single-to-multi-account layout jump. */
export async function preloadAccountInboxPreferences(): Promise<void> {
  await Promise.all([allAccounts.load(), accountOrder.load(), collapsedAccounts.load()]);
}

export function useAllAccounts() {
  useEffect(() => {
    void allAccounts.load();
  }, []);
  return useSyncExternalStore(allAccounts.subscribe, allAccounts.get);
}

export function useAccountOrder() {
  useEffect(() => {
    void accountOrder.load();
  }, []);
  return useSyncExternalStore(accountOrder.subscribe, accountOrder.get);
}

export function useCollapsedAccounts() {
  useEffect(() => {
    void collapsedAccounts.load();
  }, []);
  return useSyncExternalStore(collapsedAccounts.subscribe, collapsedAccounts.get);
}
