import {
  activeOrganizationForSpace,
  canDeleteOrganization,
  canManageOrganizationMembers,
  organizationLandingSpaceId,
  organizationOfSpace,
} from "@rakazo/core/organizations";
import { bestEffort } from "@rakazo/logging/best-effort";
import * as z from "zod";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { invited, KEPT, reply, rpc, serverBase } from "../api/client.ts";
import { initial } from "../common/initial.ts";
import { gone } from "../spaces/spaces.ts";

type Organization = Result<"organization">;

const LastOrganizationSpaces = z.record(z.string(), z.string());

function lastOrganizationSpaces(store: Store): Record<string, string> {
  try {
    const read = LastOrganizationSpaces.safeParse(
      JSON.parse(store.get(KEPT.organizationSpaces) ?? "{}"),
    );
    return read.success ? read.data : {};
  } catch {
    return {};
  }
}

const NONE: Organization = {
  read: true,
  id: "",
  name: "",
  canRename: false,
  canDelete: false,
  canManageMembers: false,
  members: [],
  invitations: [],
};

export const organizationSources: Pick<
  Sources,
  | "organization"
  | "organizationChoices"
  | "renameOrganization"
  | "inviteToOrganization"
  | "setOrganizationRole"
  | "removeOrganizationMember"
  | "cancelOrganizationInvitation"
  | "deleteOrganization"
  | "createOrganization"
> = {
  // The organization the Space shown belongs to.
  organization: async ([spaceId], store) => {
    const list = await rpc(store, "organizations/list", undefined);
    const organization = activeOrganizationForSpace(list, spaceId);
    if (!organization) return NONE;
    const people = await rpc(store, "organizations/members/list", {
      organizationId: organization.id,
    });
    return {
      read: true,
      id: organization.id,
      name: organization.name,
      canRename: organization.canManage,
      canDelete: canDeleteOrganization(list.organizations, organization),
      canManageMembers: canManageOrganizationMembers(organization) && people.canManage,
      members: people.members.map((member) => ({
        id: member.userId,
        name: member.name || member.email,
        email: member.email,
        initial: initial(member.name || member.email),
        role: member.guest ? "guest" : member.role,
        manageable: member.manageable,
        roleChangeable: member.roleChangeable,
      })),
      invitations: people.invitations.map(({ id, email, url }) => ({ id, email, url })),
    };
  },

  organizationChoices: async ([spaceId], store) => {
    const base = serverBase(store);
    const token = store.get(KEPT.token);
    if (!spaceId || !token) return [];
    const list = await bestEffort(
      "Read the account's organizations",
      rpc(store, "organizations/list", undefined, { base, token, space: spaceId }),
    );
    if (!list || serverBase(store) !== base || store.get(KEPT.token) !== token) return [];
    const requested = store.get(KEPT.space);
    if (requested && requested !== spaceId) return [];
    const active = activeOrganizationForSpace(list, spaceId);
    const current = organizationOfSpace(list.organizations, spaceId);
    const saved = lastOrganizationSpaces(store);
    if (list.organizations.length > 1 && current && saved[current.id] !== spaceId) {
      saved[current.id] = spaceId;
      store.set(KEPT.organizationSpaces, JSON.stringify(saved));
    }
    return list.organizations.map((organization) => ({
      id: organization.id,
      title: organization.name,
      spaceId: organizationLandingSpaceId(organization, saved),
      active: organization.id === active?.id,
    }));
  },

  renameOrganization: ([organizationId, name], store) =>
    reply(async () => {
      await rpc(store, "organizations/rename", { organizationId, name: name.trim() });
    }),

  inviteToOrganization: ([organizationId, email], store) =>
    invited(async () => {
      const link = await rpc(store, "organizations/invitations/create", {
        organizationId,
        email: email.trim(),
      });
      return { url: link.url, emailed: link.emailed };
    }),

  setOrganizationRole: ([organizationId, userId, role], store) =>
    reply(async () => {
      if (role !== "admin" && role !== "member")
        throw new Error(`Unknown organization role: ${role}`);
      await rpc(store, "organizations/members/setRole", { organizationId, userId, role });
    }),

  removeOrganizationMember: ([organizationId, userId], store) =>
    reply(async () => {
      await rpc(store, "organizations/members/remove", { organizationId, userId });
    }),

  cancelOrganizationInvitation: ([organizationId, invitationId], store) =>
    reply(async () => {
      await rpc(store, "organizations/invitations/cancel", { organizationId, invitationId });
    }),

  // The organization shown is the one of the Space shown, so deleting it always moves this device.
  deleteOrganization: ([organizationId], store) =>
    gone(store, true, () => rpc(store, "organizations/remove", { organizationId })),

  createOrganization: async ([name], store) => {
    let spaceId = "";
    const { error } = await reply(async () => {
      spaceId = (await rpc(store, "organizations/create", { name: name.trim() })).defaultSpaceId;
    });
    return { error, spaceId };
  },
};
