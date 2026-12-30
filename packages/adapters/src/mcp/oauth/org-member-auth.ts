export type OrgMcpAuthMode = "shared" | "per_member";

export interface OrgMcpCredentialTarget {
  mode: OrgMcpAuthMode;
  serverName: string;
  /** Admin/shared credential ID for `mode: "shared"`. */
  sharedCredentialId: string | null;
  /** Per-member credential IDs keyed by userId for `mode: "per_member"`. */
  memberCredentials: ReadonlyMap<string, string>;
  /** User the bot is acting for in this run (for routines, the routine owner). */
  actingUserId: string | null;
  /** True when the run has no person present (for example a routine or webhook). */
  unattended?: boolean;
  /** Routine owner ID, used when `unattended` is true. */
  routineOwnerId?: string | null;
}

export type OrgMcpCredentialResolution =
  | {
      ok: true;
      mode: OrgMcpAuthMode;
      credentialId: string;
      /** User whose credential is used; `null` for the organization's shared sign-in. */
      credentialOwnerUserId: string | null;
    }
  | {
      ok: false;
      reason: "no_acting_user" | "member_not_connected" | "shared_not_connected";
      message: string;
    };

/**
 * Selects which credential an organization MCP server uses for a run.
 * - `shared` (default): uses the organization's shared sign-in.
 * - `per_member`: uses only the acting user's (or routine owner's) own sign-in.
 *   Never falls back to another member's or the admin's credential.
 */
export function resolveOrgMcpCredential(input: OrgMcpCredentialTarget): OrgMcpCredentialResolution {
  if (input.mode === "shared") {
    if (!input.sharedCredentialId) {
      return {
        ok: false,
        reason: "shared_not_connected",
        message: `${input.serverName} is not connected by an organization admin.`,
      };
    }
    return {
      ok: true,
      mode: "shared",
      credentialId: input.sharedCredentialId,
      credentialOwnerUserId: null,
    };
  }

  const targetUserId = input.unattended
    ? input.routineOwnerId?.trim() || null
    : input.actingUserId?.trim() || null;
  if (!targetUserId) {
    return {
      ok: false,
      reason: "no_acting_user",
      message: `Connect your account to ${input.serverName} to use it in this run.`,
    };
  }

  const memberCredentialId = input.memberCredentials.get(targetUserId);
  if (!memberCredentialId) {
    return {
      ok: false,
      reason: "member_not_connected",
      message: `Connect your own account to ${input.serverName} in Settings before using it.`,
    };
  }
  return {
    ok: true,
    mode: "per_member",
    credentialId: memberCredentialId,
    credentialOwnerUserId: targetUserId,
  };
}
