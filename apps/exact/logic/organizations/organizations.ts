import {
  activeOrganizationForSpace,
  canDeleteOrganization,
  canManageOrganizationMembers,
} from "@rakazo/core/organizations";
import type { Result, Sources } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rpc } from "../api/client.ts";
import { initial } from "../common/initial.ts";
import { gone } from "../spaces/spaces.ts";

type Organization = Result<"organization">;

const NONE: Organization = {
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
        role: member.role,
        manageable: member.manageable,
        roleChangeable: member.roleChangeable,
      })),
      invitations: people.invitations.map(({ id, email, url }) => ({ id, email, url })),
    };
  },

  renameOrganization: ([organizationId, name], store) =>
    reply(async () => {
      await rpc(store, "organizations/rename", { organizationId, name: name.trim() });
    }),

  inviteToOrganization: async ([organizationId, email], store) => {
    let sent = { url: "", emailed: false };
    const { error } = await reply(async () => {
      sent = await rpc(store, "organizations/invitations/create", {
        organizationId,
        email: email.trim(),
      });
    });
    return { error, ...sent };
  },

  setOrganizationRole: ([organizationId, userId, role], store) =>
    reply(async () => {
      if (role !== "admin" && role !== "member")
        throw new Refusal("Something went wrong. Try again.");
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

  // The server moves this person out of the organization it deletes, wherever they were in it.
  deleteOrganization: ([organizationId], store) =>
    gone(store, store.get(KEPT.space) ?? "", () =>
      rpc(store, "organizations/remove", { organizationId }),
    ),

  createOrganization: async ([name], store) => {
    let spaceId = "";
    const { error } = await reply(async () => {
      spaceId = (await rpc(store, "organizations/create", { name: name.trim() })).defaultSpaceId;
    });
    return { error, spaceId };
  },
};
