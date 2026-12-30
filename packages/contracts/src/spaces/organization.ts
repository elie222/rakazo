import * as z from "zod";
import { Id } from "../ids.js";
import { PersonSchema } from "./person.js";

/** The organization's one owner, admins who manage its members with them, and everyone else. */
export const OrganizationRoleSchema = z.enum(["owner", "admin", "member"]);
export type OrganizationRole = z.infer<typeof OrganizationRoleSchema>;

export const MonthlyCreditBudgetSchema = z.number().int().min(0).max(2_147_483_647).nullable();

export const OrganizationMemberSchema = PersonSchema.extend({
  role: OrganizationRoleSchema,
  monthlyUsage: z
    .object({
      editable: z.boolean(),
      calls: z.number(),
      tokens: z.number(),
      missingTokens: z.number(),
      measuredUsd: z.number(),
      estimatedUsd: z.number(),
      unpriced: z.number(),
      settledUsd: z.number(),
      reservedUsd: z.number(),
      budgetCents: MonthlyCreditBudgetSchema,
    })
    .optional(),
  /** Only managers see guests, who belong to individual Spaces. */
  guest: z.boolean().optional(),
  /** Whether the viewer may remove them: never the owner or themselves. */
  manageable: z.boolean(),
  /** Whether the viewer may make them an admin or a member: not while their removal is unfinished. */
  roleChangeable: z.boolean(),
});
export type OrganizationMember = z.infer<typeof OrganizationMemberSchema>;

export const InvitationEmailSchema = z.email().max(254);

export const OrganizationInvitationSchema = z.object({
  id: Id,
  email: z.string(),
  /** The link to accept it, for sharing by hand when no email arrives. */
  url: z.string().url(),
  expiresAt: z.string(),
});
export type OrganizationInvitation = z.infer<typeof OrganizationInvitationSchema>;

export const OrganizationMembersSchema = z.object({
  members: z.array(OrganizationMemberSchema),
  /** Pending invitations; empty for someone who cannot manage members. */
  invitations: z.array(OrganizationInvitationSchema),
  /** True for the owner and admins: they invite, change roles and remove people. */
  canManage: z.boolean(),
  /** Email domains new members must be on; empty lets anyone in. */
  allowedDomains: z.array(z.string()),
});
export type OrganizationMembers = z.infer<typeof OrganizationMembersSchema>;

export const OrganizationInvitationPreviewSchema = z.object({
  organizationName: z.string(),
  inviterName: z.string(),
});
export type OrganizationInvitationPreview = z.infer<typeof OrganizationInvitationPreviewSchema>;

export const OrganizationPolicySchema = z.object({
  allowGuests: z.boolean(),
  allowPersonalMcp: z.boolean(),
  allowCustomApis: z.boolean(),
  allowPersonalPlugins: z.boolean(),
  allowPersonalModels: z.boolean(),
  allowNeverAsk: z.boolean(),
  allowPermanentApprovals: z.boolean(),
});
export type OrganizationPolicy = z.infer<typeof OrganizationPolicySchema>;
export const OrganizationPolicyKeySchema = OrganizationPolicySchema.keyof();

/** Every organization the signed-in user belongs to, and which one the current Space belongs to. */
export const OrganizationListSchema = z.object({
  activeOrganizationId: Id,
  organizations: z.array(
    z.object({
      id: Id,
      name: z.string(),
      /** Where the user lands in it: its default Space if they belong to it, else their own. */
      defaultSpaceId: Id,
      spaceIds: z.array(Id),
      pausedSpaceIds: z.array(Id).optional(),
      /** Whether the user owns it, so can rename or delete it. */
      canManage: z.boolean(),
      role: OrganizationRoleSchema,
      /** Everyone in it but guests, the user included. */
      policy: OrganizationPolicySchema.optional(),
      memberCount: z.number().int().positive(),
      /** A chat in it is unread for the user and not snoozed. Missing from an older server. */
      hasUnread: z.boolean().optional(),
    }),
  ),
});
export type OrganizationList = z.infer<typeof OrganizationListSchema>;

/** Blank removes a limit. Invalid input must never remove it. */
export function parseCreditBudget(text: string): number | null | undefined {
  const value = text.trim().replace(",", ".");
  if (!value) return null;
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return undefined;
  return MonthlyCreditBudgetSchema.safeParse(Math.round(Number(value) * 100)).data;
}
