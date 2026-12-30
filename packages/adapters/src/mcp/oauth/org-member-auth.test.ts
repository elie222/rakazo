import { describe, expect, it } from "vitest";
import { resolveOrgMcpCredential } from "./org-member-auth.js";

describe("resolveOrgMcpCredential", () => {
  it("uses the shared credential when mode is shared", () => {
    expect(
      resolveOrgMcpCredential({
        mode: "shared",
        serverName: "Warehouse",
        sharedCredentialId: "cred-shared",
        memberCredentials: new Map([["user-a", "cred-a"]]),
        actingUserId: "user-b",
      }),
    ).toEqual({
      ok: true,
      mode: "shared",
      credentialId: "cred-shared",
      credentialOwnerUserId: null,
    });
  });

  it("uses only the acting member's own credential and never falls back", () => {
    const memberCredentials = new Map([["user-a", "cred-a"]]);
    expect(
      resolveOrgMcpCredential({
        mode: "per_member",
        serverName: "Warehouse",
        sharedCredentialId: "cred-shared",
        memberCredentials,
        actingUserId: "user-a",
      }),
    ).toEqual({
      ok: true,
      mode: "per_member",
      credentialId: "cred-a",
      credentialOwnerUserId: "user-a",
    });

    expect(
      resolveOrgMcpCredential({
        mode: "per_member",
        serverName: "Warehouse",
        sharedCredentialId: "cred-shared",
        memberCredentials,
        actingUserId: "user-b",
      }),
    ).toEqual({
      ok: false,
      reason: "member_not_connected",
      message: "Connect your own account to Warehouse in Settings before using it.",
    });
  });

  it("uses the routine owner's credential for unattended runs and refuses when absent", () => {
    const memberCredentials = new Map([["owner-1", "cred-owner"]]);
    expect(
      resolveOrgMcpCredential({
        mode: "per_member",
        serverName: "Warehouse",
        sharedCredentialId: "cred-shared",
        memberCredentials,
        actingUserId: null,
        unattended: true,
        routineOwnerId: "owner-1",
      }),
    ).toEqual({
      ok: true,
      mode: "per_member",
      credentialId: "cred-owner",
      credentialOwnerUserId: "owner-1",
    });

    expect(
      resolveOrgMcpCredential({
        mode: "per_member",
        serverName: "Warehouse",
        sharedCredentialId: "cred-shared",
        memberCredentials,
        actingUserId: "user-other",
        unattended: true,
        routineOwnerId: null,
      }),
    ).toEqual({
      ok: false,
      reason: "no_acting_user",
      message: "Connect your account to Warehouse to use it in this run.",
    });
  });
});
