import { describe, expect, it } from "vitest";
import {
  removeRememberedAccount,
  resolveAccountSwitchTarget,
  upsertRememberedAccount,
} from "./remembered-accounts.js";

describe("remembered account switcher helpers", () => {
  it("upserts metadata without secrets and orders most-recently-used first", () => {
    const a = {
      serverOrigin: "https://app.example.com",
      userId: "u1",
      email: "a@example.com",
      name: "Alice",
      lastUsedAt: 100,
    };
    const b = {
      serverOrigin: "https://app.example.com",
      userId: "u2",
      email: "b@example.com",
      lastUsedAt: 200,
    };
    const list = upsertRememberedAccount([a], b);
    expect(list.map((entry) => entry.userId)).toEqual(["u2", "u1"]);

    const updated = upsertRememberedAccount(list, { ...a, lastUsedAt: 300 });
    expect(updated.map((entry) => entry.userId)).toEqual(["u1", "u2"]);
  });

  it("removes only the targeted account and resolves switches strictly by origin and user", () => {
    const accounts = [
      {
        serverOrigin: "https://s1.example.com",
        userId: "u1",
        email: "a@example.com",
        lastUsedAt: 100,
      },
      {
        serverOrigin: "https://s2.example.com",
        userId: "u1",
        email: "a@example.com",
        lastUsedAt: 200,
      },
    ];
    expect(
      resolveAccountSwitchTarget(accounts, {
        serverOrigin: "https://s1.example.com",
        userId: "u1",
      })?.lastUsedAt,
    ).toBe(100);
    expect(
      resolveAccountSwitchTarget(accounts, {
        serverOrigin: "https://other.example.com",
        userId: "u1",
      }),
    ).toBeNull();
    const afterRemove = removeRememberedAccount(accounts, {
      serverOrigin: "https://s1.example.com",
      userId: "u1",
    });
    expect(afterRemove).toHaveLength(1);
    expect(afterRemove[0]?.serverOrigin).toBe("https://s2.example.com");
  });
});
