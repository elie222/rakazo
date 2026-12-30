import { describe, expect, it } from "vitest";
import type { VaultCredentialShareRule } from "./shared-vault-credential.js";
import {
  resolveVaultCredential,
  summarizeSharedCredentialForMember,
} from "./shared-vault-credential.js";

const sharedReadOnly: VaultCredentialShareRule = {
  id: "cred-shared",
  name: "INVENTORY_API_TOKEN",
  ownerUserId: "owner-1",
  spaceId: "space-ops",
  shared: true,
  allowedBotIds: ["bot-inventory"],
  allowedMethods: ["GET"],
};

describe("resolveVaultCredential", () => {
  it("prefers the caller's personal credential over a shared one", () => {
    const personal: VaultCredentialShareRule = {
      id: "cred-personal",
      name: "INVENTORY_API_TOKEN",
      ownerUserId: "member-2",
      spaceId: "space-ops",
      shared: false,
      allowedBotIds: [],
    };
    const resolved = resolveVaultCredential({
      name: "INVENTORY_API_TOKEN",
      spaceId: "space-ops",
      botId: "bot-inventory",
      callerUserId: "member-2",
      callerIsGuest: false,
      method: "POST",
      credentials: [sharedReadOnly, personal],
    });
    expect(resolved).toEqual({
      source: "personal",
      credential: personal,
      ownerUserId: "member-2",
      actingUserId: "member-2",
    });
  });

  it("allows a full Space member to use a matching shared credential on an allowed bot", () => {
    const resolved = resolveVaultCredential({
      name: "INVENTORY_API_TOKEN",
      spaceId: "space-ops",
      botId: "bot-inventory",
      callerUserId: "member-2",
      callerIsGuest: false,
      method: "get",
      credentials: [sharedReadOnly],
    });
    expect(resolved).toEqual({
      source: "shared",
      credential: sharedReadOnly,
      ownerUserId: "owner-1",
      actingUserId: "member-2",
    });
    expect(summarizeSharedCredentialForMember(resolved!, "Alice")).toEqual({
      id: "cred-shared",
      name: "INVENTORY_API_TOKEN",
      shared: true,
      ownerDisplayName: "Alice",
    });
  });

  it("denies unshared items, wrong Space, wrong bot, empty bot list, guests, and disallowed methods", () => {
    const base = {
      name: "INVENTORY_API_TOKEN",
      spaceId: "space-ops",
      botId: "bot-inventory",
      callerUserId: "member-2",
      callerIsGuest: false,
      method: "GET",
    };

    expect(
      resolveVaultCredential({
        ...base,
        credentials: [{ ...sharedReadOnly, shared: false }],
      }),
    ).toBeNull();
    expect(
      resolveVaultCredential({
        ...base,
        spaceId: "space-other",
        credentials: [sharedReadOnly],
      }),
    ).toBeNull();
    expect(
      resolveVaultCredential({
        ...base,
        botId: "bot-other",
        credentials: [sharedReadOnly],
      }),
    ).toBeNull();
    expect(
      resolveVaultCredential({
        ...base,
        credentials: [{ ...sharedReadOnly, allowedBotIds: [] }],
      }),
    ).toBeNull();
    expect(
      resolveVaultCredential({
        ...base,
        callerIsGuest: true,
        credentials: [sharedReadOnly],
      }),
    ).toBeNull();
    expect(
      resolveVaultCredential({
        ...base,
        method: "DELETE",
        credentials: [sharedReadOnly],
      }),
    ).toBeNull();
    expect(
      resolveVaultCredential({
        ...base,
        credentials: [{ ...sharedReadOnly, allowedMemberIds: ["member-3"] }],
      }),
    ).toBeNull();
  });

  it("allows guests only when explicitly opted in", () => {
    const resolved = resolveVaultCredential({
      name: "INVENTORY_API_TOKEN",
      spaceId: "space-ops",
      botId: "bot-inventory",
      callerUserId: "guest-1",
      callerIsGuest: true,
      method: "GET",
      credentials: [{ ...sharedReadOnly, allowGuests: true }],
    });
    expect(resolved?.source).toBe("shared");
  });
});
