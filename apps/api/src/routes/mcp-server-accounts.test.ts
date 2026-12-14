import type { Actor } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { accountSlug, probeMoved } from "./mcp-server-accounts.js";

describe("accountSlug", () => {
  it("never repeats the parent's slug", () => {
    expect(accountSlug("gmail", "Work")).toBe("gmail-work");
    const full = "a".repeat(64);
    for (const label of ["Work", "仕事"]) {
      const slug = accountSlug(full, label);
      expect(slug).not.toBe(full);
      expect(slug.length).toBeLessThanOrEqual(64);
    }
  });

  it("keeps accounts of parents alike only at the start apart", () => {
    const shared = "b".repeat(60);
    const first = accountSlug(`${shared}-one`, "Work");
    expect(first).not.toBe(accountSlug(`${shared}-two`, "Work"));
    expect(first.length).toBeLessThanOrEqual(64);
    expect(first).toBe(accountSlug(`${shared}-one`, "Work"));
  });

  it("gives the same label the same slug, so a repeated name is refused", () => {
    expect(accountSlug("gmail", "仕事")).toBe(accountSlug("gmail", " 仕事 "));
    expect(accountSlug("gmail", "仕事")).not.toBe(accountSlug("gmail", "個人"));
  });
});

describe("probeMoved", () => {
  it("keeps checking the other moved accounts when one check fails", async () => {
    const actor = { userId: "user-1", spaceId: "space-1" } as Actor;
    const moved = [
      { id: "acct-1", spaceId: "space-1" },
      { id: "acct-2", spaceId: "space-2" },
    ] as Parameters<typeof probeMoved>[1];
    const probed: string[] = [];
    const db = { space: { findUnique: async () => ({ pausedAt: null }) } } as never;
    await expect(
      probeMoved(db, moved, actor, async (account, owner) => {
        probed.push(`${account.id}@${owner.spaceId}`);
        if (account.id === "acct-1") throw new Error("secret store unavailable");
      }),
    ).resolves.toBeUndefined();
    expect(probed).toEqual(["acct-1@space-1", "acct-2@space-2"]);
  });

  it("checks no account whose Space is paused", async () => {
    const actor = { userId: "user-1", spaceId: "space-1" } as Actor;
    const moved = [
      { id: "acct-1", spaceId: "space-1" },
      { id: "acct-2", spaceId: "space-paused" },
    ] as Parameters<typeof probeMoved>[1];
    const db = {
      space: {
        findUnique: async ({ where }: { where: { id: string } }) => ({
          pausedAt: where.id === "space-paused" ? new Date() : null,
        }),
      },
    } as never;
    const probed: string[] = [];
    await probeMoved(db, moved, actor, async (account) => {
      probed.push(account.id);
    });
    expect(probed).toEqual(["acct-1"]);
  });
});
