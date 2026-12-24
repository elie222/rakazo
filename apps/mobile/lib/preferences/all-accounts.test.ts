import * as SecureStore from "expo-secure-store";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  accountKey,
  accountOrder,
  collapsedAccounts,
  moveAccount,
  moveAccountInOrder,
  orderAccounts,
  toggleCollapsedAccount,
} from "./all-accounts";

describe("multi-account inbox preferences", () => {
  const cloud = { key: accountKey({ apiBase: "https://api.rakazo.ai", userId: "u1" }) };
  const selfHosted = { key: accountKey({ apiBase: "https://home.example.com", userId: "u2" }) };
  const work = { key: accountKey({ apiBase: "https://work.example.com", userId: "u3" }) };

  beforeEach(async () => {
    vi.mocked(SecureStore.setItemAsync).mockClear();
    vi.mocked(SecureStore.deleteItemAsync).mockClear();
    await accountOrder.set([]);
    await collapsedAccounts.set(new Set());
    vi.mocked(SecureStore.setItemAsync).mockClear();
    vi.mocked(SecureStore.deleteItemAsync).mockClear();
  });

  it("orders accounts by saved order, appends new ones, and ignores removed ones", () => {
    expect(orderAccounts([cloud, selfHosted], [])).toEqual([cloud, selfHosted]);
    expect(orderAccounts([cloud, selfHosted], [selfHosted.key, cloud.key])).toEqual([
      selfHosted,
      cloud,
    ]);
    expect(
      orderAccounts([cloud, selfHosted, work], ["removed-key", selfHosted.key, cloud.key]),
    ).toEqual([selfHosted, cloud, work]);
  });

  it("moves an account up or down within bounds and persists the order", async () => {
    const keys = [cloud.key, selfHosted.key, work.key];
    expect(moveAccountInOrder(keys, cloud.key, -1)).toBeNull();
    expect(moveAccountInOrder(keys, work.key, 1)).toBeNull();
    expect(moveAccountInOrder(keys, selfHosted.key, -1)).toEqual([
      selfHosted.key,
      cloud.key,
      work.key,
    ]);

    await moveAccount(keys, selfHosted.key, -1);
    expect(accountOrder.get()).toEqual([selfHosted.key, cloud.key, work.key]);
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
      "rakazo.inbox.account-order",
      JSON.stringify([selfHosted.key, cloud.key, work.key]),
    );
  });

  it("toggles collapsed accounts and clears storage when none remain collapsed", async () => {
    await toggleCollapsedAccount(cloud.key);
    expect(collapsedAccounts.get()).toEqual(new Set([cloud.key]));
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
      "rakazo.inbox.collapsed-accounts",
      JSON.stringify([cloud.key]),
    );

    await toggleCollapsedAccount(cloud.key);
    expect(collapsedAccounts.get()).toEqual(new Set());
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("rakazo.inbox.collapsed-accounts");
  });
});
