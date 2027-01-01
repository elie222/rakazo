import { ORPCError } from "@orpc/server";
import { organizationInvitationEmail } from "@rakazo/auth";
import { InvitationEmailSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  acceptOrganizationInvitation,
  addOrganizationAllowedDomain,
  cancelOrganizationInvitation,
  createOrganizationForUser,
  createOrganizationInvitation,
  firstOrganizationSpace,
  forgetRevokedMember,
  GUEST_ROLE,
  getOrganizationIntegrations,
  InvalidSpaceNameError,
  leaveOrganizationSpaces,
  listMemberOrganizations,
  listOrganizationMembers,
  OrganizationAdminRequiredError,
  previewOrganizationInvitation,
  recordAuditEvent,
  recordAuditEventInTransaction,
  removeOrganizationAllowedDomain,
  renameOrganization,
  revokeOrganizationMember,
  runAsSystem,
  setMemberBudget,
  setOrganizationMemberRole,
  setOrganizationPolicy,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { deleteOrganization } from "../account/account-deletion.js";
import { invitationRecipientKey, sendInvitationEmail } from "../email/invitation-email.js";
import type { RouterDeps } from "../router.js";
import { signalOrganizationCapabilities } from "../spaces/organization-capabilities.js";
import { afterSpaceDeparture } from "../spaces/space-departure.js";
import type { RouterContext } from "./context.js";
import { organizationVaultRoutes } from "./organization-vault.js";

function invitationUrl(deps: RouterDeps, invitationId: string): string {
  return new URL(`/join/${invitationId}`, deps.env.webOrigin).toString();
}

export function organizationsRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;

  function invite(userId: string, input: { organizationId: string; email: string }) {
    return runAsSystem("invite someone to an organization", async () => {
      const invitation = await createOrganizationInvitation(deps.prisma, {
        organizationId: input.organizationId,
        userId: userId,
        email: input.email,
        sendsEmail: Boolean(deps.email),
        recipientKey: invitationRecipientKey(deps),
      });
      // Past an address's daily limit the pending invitation comes back unchanged.
      if (invitation.created) {
        await recordAuditEvent({
          action: "organization.invitation.created",
          actor: { type: "user", id: userId },
          organizationId: input.organizationId,
          target: { type: "invitation", id: invitation.id },
        });
        void deps.events?.publishOrganizationChange?.(input.organizationId);
      }
      const url = invitationUrl(deps, invitation.id);
      const emailed =
        invitation.send &&
        (await sendInvitationEmail(deps, userId, invitation.email, (locale) =>
          organizationInvitationEmail(invitation.email, { ...invitation, url }, locale),
        ));
      return { url, emailed };
    });
  }

  /** Adds or removes one allowed email domain, and signals a real change. */
  function changeAllowedDomain(
    operation: "add" | "remove",
    userId: string,
    input: { organizationId: string; domain: string },
  ) {
    const change =
      operation === "add" ? addOrganizationAllowedDomain : removeOrganizationAllowedDomain;
    return runAsSystem("change an organization's allowed email domains", async () => {
      const saved = await change(deps.prisma, {
        ...input,
        userId,
        recordAudit: recordAuditEventInTransaction,
      });
      if (saved.changed) void deps.events?.publishOrganizationChange?.(input.organizationId);
      return { allowedDomains: saved.allowedDomains };
    });
  }

  return {
    organizations: {
      integrations: authed.organizations.integrations.handler(({ context }) =>
        runAsSystem("summarize integration counts for an organization administrator", () =>
          getOrganizationIntegrations(deps.prisma, context.actor),
        ),
      ),
      vault: organizationVaultRoutes(ctx),
      setPolicy: authed.organizations.setPolicy.handler(({ context, input }) =>
        runAsSystem("change an organization's policy", async () => {
          const changed = await setOrganizationPolicy(deps.prisma, {
            ...input,
            userId: context.actor.userId,
          });
          if (changed) {
            void deps.events?.publishOrganizationChange?.(input.organizationId);
            if (
              input.key === "allowPersonalMcp" ||
              input.key === "allowPersonalPlugins" ||
              input.key === "allowCustomApis"
            )
              void signalOrganizationCapabilities(deps.prisma, deps.events, input.organizationId);
          }
          return { ok: true as const };
        }),
      ),
      list: authed.organizations.list.handler(({ context }) =>
        runAsSystem("list the organizations a user belongs to", () =>
          listMemberOrganizations(deps.prisma, context.actor),
        ),
      ),
      create: authed.organizations.create.handler(({ context, input }) =>
        runAsSystem("create an organization for its owner", async () => {
          let organization: Awaited<ReturnType<typeof createOrganizationForUser>>;
          try {
            organization = await createOrganizationForUser(deps.prisma, {
              userId: context.actor.userId,
              name: input.name,
            });
          } catch (error) {
            if (error instanceof InvalidSpaceNameError) throw invalidOrganizationName();
            throw error;
          }
          await recordAuditEvent({
            action: "organization.created",
            actor: { type: "user", id: context.actor.userId },
            organizationId: organization.id,
            target: { type: "organization", id: organization.id, label: organization.name },
          });
          return organization;
        }),
      ),
      rename: authed.organizations.rename.handler(({ context, input }) =>
        runAsSystem("rename an organization for its owner", async () => {
          let renamed: { id: string; name: string };
          try {
            renamed = await renameOrganization(deps.prisma, {
              userId: context.actor.userId,
              organizationId: input.organizationId,
              name: input.name,
            });
          } catch (error) {
            if (error instanceof InvalidSpaceNameError) throw invalidOrganizationName();
            throw error;
          }
          await recordAuditEvent({
            action: "organization.renamed",
            actor: { type: "user", id: context.actor.userId },
            organizationId: renamed.id,
            target: { type: "organization", id: renamed.id, label: renamed.name },
          });
          void deps.events?.publishOrganizationChange?.(renamed.id);
          return renamed;
        }),
      ),
      members: {
        list: authed.organizations.members.list.handler(({ context, input }) =>
          runAsSystem("list an organization's members for one of them", async () => {
            const listed = await listOrganizationMembers(deps.prisma, {
              organizationId: input.organizationId,
              userId: context.actor.userId,
            });
            return {
              ...listed,
              invitations: listed.invitations.map((invitation) => ({
                id: invitation.id,
                email: invitation.email,
                url: invitationUrl(deps, invitation.id),
                expiresAt: invitation.expiresAt.toISOString(),
              })),
            };
          }),
        ),
        setBudget: authed.organizations.members.setBudget.handler(({ context, input }) =>
          runAsSystem("set a member's organization credit budget", async () => {
            await setMemberBudget(deps.prisma, {
              organizationId: input.organizationId,
              userId: context.actor.userId,
              memberUserId: input.userId,
              budgetCents: input.budgetCents,
              recordAudit: recordAuditEventInTransaction,
            });
            void deps.events?.publishOrganizationChange?.(input.organizationId);
            return { ok: true as const };
          }),
        ),
        setRole: authed.organizations.members.setRole.handler(({ context, input }) =>
          runAsSystem("change an organization member's role", async () => {
            const { email, previousRole } = await setOrganizationMemberRole(deps.prisma, {
              organizationId: input.organizationId,
              userId: context.actor.userId,
              memberUserId: input.userId,
              role: input.role,
            });
            if (previousRole !== input.role)
              await recordAuditEvent({
                action: "organization.member.role_changed",
                actor: { type: "user", id: context.actor.userId },
                organizationId: input.organizationId,
                target: { type: "user", id: input.userId, label: email },
                metadata: { previousRole, newRole: input.role },
              });
            void deps.events?.publishOrganizationChange?.(input.organizationId);
            return { ok: true as const };
          }),
        ),
        addAllowedDomain: authed.organizations.members.addAllowedDomain.handler(
          ({ context, input }) => changeAllowedDomain("add", context.actor.userId, input),
        ),
        removeAllowedDomain: authed.organizations.members.removeAllowedDomain.handler(
          ({ context, input }) => changeAllowedDomain("remove", context.actor.userId, input),
        ),
        remove: authed.organizations.members.remove.handler(({ context, input }) =>
          runAsSystem("remove someone from an organization", async () => {
            const ref = {
              organizationId: input.organizationId,
              userId: context.actor.userId,
              memberUserId: input.userId,
            };
            await revokeOrganizationMember(deps.prisma, ref);
            // The members changed once the revocation committed, so they hear it even if a later
            // step fails; the removed person's own list loses the organization too.
            try {
              // A busy billing provider must never delay revoking access to Spaces.
              void bestEffort(
                "seat count after a removal",
                deps.billing?.syncSeats(input.organizationId),
              );
              await leaveOrganizationSpaces(
                deps,
                {
                  organizationId: input.organizationId,
                  userId: input.userId,
                  removedBy: context.actor.userId,
                },
                async (departure) => {
                  await afterSpaceDeparture(
                    deps,
                    { spaceId: departure.spaceId, userId: context.actor.userId },
                    departure,
                    input.userId,
                  );
                  // Whoever took the Space over sees it change, as when they leave it.
                  void deps.events?.publishRosterChange?.({ spaceIds: [departure.spaceId] });
                },
              );
              await forgetRevokedMember(deps.prisma, ref);
              // Someone who accepted a new invitation meanwhile stays, and is not recorded as removed.
              const rejoined = await deps.prisma.member.findFirst({
                where: {
                  organizationId: input.organizationId,
                  userId: input.userId,
                  role: { not: GUEST_ROLE },
                },
                select: { id: true },
              });
              if (!rejoined)
                await recordAuditEvent({
                  action: "organization.member.removed",
                  actor: { type: "user", id: context.actor.userId },
                  organizationId: input.organizationId,
                  target: { type: "user", id: input.userId },
                });
            } finally {
              void deps.events?.publishOrganizationChange?.(input.organizationId, [input.userId]);
            }
            return { ok: true as const };
          }),
        ),
      },
      invitations: {
        create: authed.organizations.invitations.create.handler(({ context, input }) =>
          invite(context.actor.userId, input),
        ),
        createMany: authed.organizations.invitations.createMany.handler(
          async ({ context, input }) => {
            const failed: string[] = [];
            const manual: { email: string; url: string }[] = [];
            const emails = new Set(input.emails.map((email) => email.toLowerCase()));
            for (const email of emails) {
              try {
                if (!InvitationEmailSchema.safeParse(email).success)
                  throw new ClientError("BAD_REQUEST", "Enter a valid email", "INVALID_EMAIL");
                const result = await invite(context.actor.userId, {
                  organizationId: input.organizationId,
                  email,
                });
                if (!result.emailed) manual.push({ email, url: result.url });
              } catch (error) {
                if (
                  !(error instanceof ClientError) ||
                  error instanceof OrganizationAdminRequiredError ||
                  emails.size === 1
                )
                  throw error;
                failed.push(email);
              }
            }
            return { failed, manual };
          },
        ),
        cancel: authed.organizations.invitations.cancel.handler(({ context, input }) =>
          runAsSystem("cancel an organization invitation", async () => {
            const cancelled = await cancelOrganizationInvitation(deps.prisma, {
              organizationId: input.organizationId,
              userId: context.actor.userId,
              invitationId: input.invitationId,
            });
            // Only a pending invitation of this organization's is recorded as cancelled.
            if (cancelled) {
              await recordAuditEvent({
                action: "organization.invitation.cancelled",
                actor: { type: "user", id: context.actor.userId },
                organizationId: input.organizationId,
                target: { type: "invitation", id: input.invitationId },
              });
              void deps.events?.publishOrganizationChange?.(input.organizationId);
            }
            return { ok: true as const };
          }),
        ),
        // The invitee is not a member yet, so these look the organization up by the invitation.
        preview: authed.organizations.invitations.preview.handler(({ context, input }) =>
          runAsSystem("preview an invitation for its invitee", () =>
            previewOrganizationInvitation(deps.prisma, {
              invitationId: input.invitationId,
              userId: context.actor.userId,
              requireVerifiedEmail: Boolean(deps.email),
            }),
          ),
        ),
        accept: authed.organizations.invitations.accept.handler(({ context, input }) =>
          runAsSystem("join an organization by invitation", async () => {
            const joined = await acceptOrganizationInvitation(deps.prisma, {
              invitationId: input.invitationId,
              userId: context.actor.userId,
              requireVerifiedEmail: Boolean(deps.email),
            });
            await recordAuditEvent({
              action: "organization.member.joined",
              actor: { type: "user", id: context.actor.userId },
              organizationId: joined.organizationId,
              target: { type: "invitation", id: input.invitationId },
            });
            void bestEffort(
              "seat count after a join",
              deps.billing?.syncSeats(joined.organizationId),
            );
            void deps.events?.publishRosterChange?.({
              spaceIds: joined.enrolledSpaceIds,
              userIds: [context.actor.userId],
            });
            void deps.events?.publishOrganizationChange?.(joined.organizationId);
            return { spaceId: joined.spaceId };
          }),
        ),
      },
      remove: authed.organizations.remove.handler(({ context, input }) =>
        runAsSystem("delete an organization with its content", async () => {
          const { userId } = context.actor;
          await deleteOrganization(deps, userId, input.organizationId);
          return {
            ok: true as const,
            activeSpaceId: await firstOrganizationSpace(deps.prisma, userId),
          };
        }),
      ),
    },
  };
}

function invalidOrganizationName() {
  return new ORPCError("BAD_REQUEST", {
    message: "Organization name must be readable and between 1 and 60 characters",
  });
}
