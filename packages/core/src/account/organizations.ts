import type {
  OrganizationList,
  OrganizationMembers,
  OrganizationRole,
  SpaceMembers,
} from "@rakazo/contracts";

type Organization = OrganizationList["organizations"][number];

/** Only multi-organization accounts show unread badges for other organizations. */
export function hasMultipleOrganizations(list: OrganizationList | undefined): boolean {
  return (list?.organizations.length ?? 0) > 1;
}

export function organizationInventoryAvailable(organization: Organization) {
  return (
    organization.spaceIds.includes(organization.defaultSpaceId) &&
    !organization.pausedSpaceIds?.includes(organization.defaultSpaceId)
  );
}

/** The Space last used in the organization on this device, else its default. */
export function organizationLandingSpaceId(
  organization: Organization,
  savedSpaceIds: Readonly<Record<string, string>>,
): string {
  const saved = savedSpaceIds[organization.id];
  return saved &&
    organization.spaceIds.includes(saved) &&
    !organization.pausedSpaceIds?.includes(saved)
    ? saved
    : organization.defaultSpaceId;
}

export function organizationOfSpace(
  organizations: readonly Organization[],
  spaceId: string | null | undefined,
): Organization | undefined {
  return spaceId
    ? organizations.find((organization) => organization.spaceIds.includes(spaceId))
    : undefined;
}

/** The selected Space takes priority over the server's last active organization. */
export function activeOrganizationForSpace(
  list: { organizations: readonly Organization[]; activeOrganizationId: string | null } | undefined,
  spaceId?: string | null,
): Organization | undefined {
  if (!list) return undefined;
  return (
    organizationOfSpace(list.organizations, spaceId) ??
    list.organizations.find((organization) => organization.id === list.activeOrganizationId)
  );
}

/**
 * Its owner can delete it while nobody else belongs to it and they still own another
 * organization to land in.
 */
export function canDeleteOrganization(
  organizations: readonly Organization[],
  organization: Organization,
): boolean {
  return (
    organization.canManage &&
    organization.memberCount === 1 &&
    organizations.filter((each) => each.canManage).length > 1
  );
}

/** The owner and admins invite people, change their roles and remove them. */
export function canManageOrganizationMembers(organization: Organization): boolean {
  return organization.role !== "member";
}

export function canShareWithOrganization(organization: Organization | undefined): boolean {
  return organization !== undefined && canManageOrganizationMembers(organization);
}

export function connectionSharingOrganization(
  organization: Organization | undefined,
): string | null {
  return organization && organization.memberCount > 1 && canManageOrganizationMembers(organization)
    ? organization.name
    : null;
}

/**
 * Who an address typed into a Space's invite belongs to: someone already in the Space, someone in
 * its organization to add directly, or someone from outside, who joins this Space alone. Null
 * until it reads as an address.
 */
export function spaceInvitee(
  list: Pick<SpaceMembers, "members" | "addable">,
  email: string,
): { kind: "member" } | { kind: "addable"; userId: string } | { kind: "outside" } | null {
  const address = email.trim().toLowerCase();
  // Split, not a regular expression, so a long pasted string costs linear time.
  const [local, domain = "", extra] = address.split("@");
  const dot = domain.lastIndexOf(".");
  // The invite takes at most 254 characters, the longest address mail can carry.
  if (!local || extra !== undefined || address.length > 254 || /\s/.test(address)) return null;
  if (dot < 1 || dot === domain.length - 1) return null;
  const owns = (person: { email: string }) => person.email.toLowerCase() === address;
  if (list.members.some(owns)) return { kind: "member" };
  const person = list.addable?.find(owns);
  return person ? { kind: "addable", userId: person.userId } : { kind: "outside" };
}

export type MemberFilter = OrganizationRole | "guest" | "invited" | "all";

export function filterOrganizationMembers(
  list: OrganizationMembers | undefined | null,
  search: string,
  filter: MemberFilter,
) {
  const term = search.trim().toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(term);
  return {
    members:
      list?.members.filter(
        (person) =>
          (filter === "all" || (person.guest ? "guest" : person.role) === filter) &&
          (matches(person.email) || matches(person.name)),
      ) ?? [],
    invitations:
      filter === "all" || filter === "invited"
        ? (list?.invitations.filter((invite) => matches(invite.email)) ?? [])
        : [],
  };
}

export function invitationAddresses(text: string) {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[\s,;]+/)
        .filter(Boolean),
    ),
  ];
}
