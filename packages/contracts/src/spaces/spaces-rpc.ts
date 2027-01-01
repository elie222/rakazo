import { oc } from "@orpc/contract";
import * as z from "zod";
import { ComputerBrowserSchema } from "../computers/computer.js";
import { Id } from "../ids.js";
import { organizationVaultRpc } from "../integrations/organization-vault.js";
import { groupId } from "../rpc/inputs.js";
import { SpaceSettingSchema } from "../settings-scope.js";
import { CreateGroupInput, GroupDetailSchema, GroupSchema, UpdateGroupInput } from "./groups.js";
import {
  InvitationEmailSchema,
  MonthlyCreditBudgetSchema,
  OrganizationInvitationPreviewSchema,
  OrganizationListSchema,
  OrganizationMembersSchema,
  OrganizationPolicyKeySchema,
  OrganizationRoleSchema,
} from "./organization.js";
import {
  SpaceInviteLinkSchema,
  SpaceInvitePreviewSchema,
  SpaceMembersSchema,
  SpaceNavigationSchema,
  SpacePauseStateSchema,
  SpaceSchema,
} from "./space.js";
import { SpacePolicySchema, SpacePolicyViewSchema } from "./space-policy.js";

const spaceName = z.string().trim().min(1).max(60);
const organizationName = spaceName;

export const spacesRpc = {
  spaces: {
    list: oc
      .input(
        z.object({ avatarFiles: z.boolean().optional(), inbox: z.boolean().optional() }).optional(),
      )
      .output(SpaceNavigationSchema),
    create: oc.input(z.object({ name: spaceName })).output(SpaceSchema),
    rename: oc
      .input(z.object({ spaceId: Id, name: spaceName }))
      .output(z.object({ id: Id, name: z.string() })),
    remove: oc
      .input(z.object({ spaceId: Id }))
      .output(z.object({ ok: z.literal(true), activeSpaceId: Id })),
    /** Owner only. Stops the Space's runs and routines without deleting anything. */
    pause: oc.input(z.object({ spaceId: Id })).output(SpacePauseStateSchema),
    /** Owner only. Lets the Space run again and queues what waited while it was paused. */
    resume: oc.input(z.object({ spaceId: Id })).output(SpacePauseStateSchema),
    members: {
      list: oc.input(z.object({ spaceId: Id })).output(SpaceMembersSchema),
      setEnrollment: oc
        .input(z.object({ spaceId: Id, spaceName, enabled: z.boolean() }))
        .output(z.object({ ok: z.literal(true) })),
      /** Owner only. Adds someone already in the Space's organization. */
      add: oc
        .input(z.object({ spaceId: Id, userId: Id }))
        .output(z.object({ ok: z.literal(true) })),
      /** Owner only. The removed person's bots, chats and routines stay with the space. */
      remove: oc
        .input(z.object({ spaceId: Id, userId: Id }))
        .output(z.object({ ok: z.literal(true) })),
      /** Members only; an owner deletes the space instead. */
      leave: oc
        .input(z.object({ spaceId: Id }))
        .output(z.object({ ok: z.literal(true), activeSpaceId: Id })),
    },
    invites: {
      /**
       * Owner only. A new single-use link each call, emailed when an address is given. Whoever
       * joins from outside the organization is a guest in this Space alone.
       */
      create: oc
        .input(z.object({ spaceId: Id, email: z.email().max(254).optional() }))
        .output(SpaceInviteLinkSchema),
      preview: oc
        .input(z.object({ token: z.string().min(1).max(200) }))
        .output(SpaceInvitePreviewSchema),
      accept: oc
        .input(z.object({ token: z.string().min(1).max(200) }))
        .output(z.object({ spaceId: Id })),
      /** Owner only. Every unused link stops working, for one that went to the wrong place. */
      cancel: oc.input(z.object({ spaceId: Id })).output(z.object({ ok: z.literal(true) })),
    },
  },
  organizations: {
    integrations: oc.output(
      z.array(
        z.object({
          kind: z.enum(["app", "mcp"]),
          name: z.string().nullable(),
          connectedMembers: z.number().int().nonnegative(),
          shared: z.number().int().nonnegative(),
        }),
      ),
    ),
    vault: organizationVaultRpc,
    list: oc.output(OrganizationListSchema),
    setPolicy: oc
      .input(
        z.object({ organizationId: Id, key: OrganizationPolicyKeySchema, allowed: z.boolean() }),
      )
      .output(z.object({ ok: z.literal(true) })),
    create: oc
      .input(z.object({ name: organizationName }))
      .output(z.object({ id: Id, name: z.string(), defaultSpaceId: Id })),
    rename: oc
      .input(z.object({ organizationId: Id, name: organizationName }))
      .output(z.object({ id: Id, name: z.string() })),
    remove: oc
      .input(z.object({ organizationId: Id }))
      .output(z.object({ ok: z.literal(true), activeSpaceId: Id })),
    members: {
      list: oc.input(z.object({ organizationId: Id })).output(OrganizationMembersSchema),
      setBudget: oc
        .input(z.object({ organizationId: Id, userId: Id, budgetCents: MonthlyCreditBudgetSchema }))
        .output(z.object({ ok: z.literal(true) })),
      /** Owner and admins. The owner's role never changes. */
      setRole: oc
        .input(
          z.object({
            organizationId: Id,
            userId: Id,
            role: OrganizationRoleSchema.exclude(["owner"]),
          }),
        )
        .output(z.object({ ok: z.literal(true) })),
      /** Owner and admins. What the person made in shared Spaces stays there. */
      remove: oc
        .input(z.object({ organizationId: Id, userId: Id }))
        .output(z.object({ ok: z.literal(true) })),
      /** Owner and admins. Members stay; pending invitations to other domains are refused. */
      addAllowedDomain: oc
        .input(z.object({ organizationId: Id, domain: z.string().max(300) }))
        .output(z.object({ allowedDomains: z.array(z.string()) })),
      /** Owner and admins. */
      removeAllowedDomain: oc
        .input(z.object({ organizationId: Id, domain: z.string().max(300) }))
        .output(z.object({ allowedDomains: z.array(z.string()) })),
    },
    invitations: {
      /** Owner and admins. Inviting the same address again renews its invitation. */
      create: oc
        .input(z.object({ organizationId: Id, email: InvitationEmailSchema }))
        .output(z.object({ url: z.string().url(), emailed: z.boolean() })),
      /** Each address is checked on its own, so a mistyped one does not stop the rest. */
      createMany: oc
        .input(
          z.object({ organizationId: Id, emails: z.array(z.string().max(254)).min(1).max(50) }),
        )
        .output(
          z.object({
            failed: z.array(z.string()),
            manual: z.array(z.object({ email: z.string(), url: z.string().url() })),
          }),
        ),
      cancel: oc
        .input(z.object({ organizationId: Id, invitationId: Id }))
        .output(z.object({ ok: z.literal(true) })),
      /** The invited person, signed in with the address it went to. */
      preview: oc.input(z.object({ invitationId: Id })).output(OrganizationInvitationPreviewSchema),
      accept: oc.input(z.object({ invitationId: Id })).output(z.object({ spaceId: Id })),
    },
  },
  groups: {
    create: oc.input(CreateGroupInput).output(GroupSchema),
    list: oc.output(z.array(GroupSchema)),
    listArchived: oc.output(z.array(GroupSchema)),
    exists: oc.input(groupId).output(z.boolean()),
    get: oc.input(groupId).output(GroupDetailSchema),
    duplicate: oc.input(groupId).output(GroupSchema),
    update: oc.input(UpdateGroupInput).output(GroupSchema),
    archive: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
    restore: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
    remove: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
  },
  /** Which account settings the bound Space overrides for the member. */
  spaceSettings: {
    browser: oc.output(
      z
        .object({
          current: ComputerBrowserSchema.nullable(),
          choices: z.array(
            z.object({
              id: ComputerBrowserSchema,
              name: z.string(),
              experimental: z.boolean().optional(),
            }),
          ),
        })
        .nullable(),
    ),
    setBrowser: oc
      .input(z.object({ browser: ComputerBrowserSchema.nullable() }))
      .output(z.object({ ok: z.literal(true) })),
    overrides: oc.output(z.array(SpaceSettingSchema)),
    /** Customizing copies the account's settings into the Space; ending it drops the copy. */
    setOverride: oc
      .input(z.object({ setting: SpaceSettingSchema, enabled: z.boolean() }))
      .output(z.array(SpaceSettingSchema)),
  },
  /** Limits the bound Space's owners set for everyone in it. Anyone in the Space reads them. */
  spacePolicy: {
    get: oc.output(SpacePolicyViewSchema),
    /** Owner only. Replaces the whole policy. */
    save: oc.input(SpacePolicySchema).output(SpacePolicyViewSchema),
  },
};
