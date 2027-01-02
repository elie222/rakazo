import { ORPCError } from "@orpc/server";
import { sandboxKindCapabilities } from "@rakazo/adapters";
import { spaceInvitationEmail } from "@rakazo/auth";
import type { Actor, SpaceNavigation } from "@rakazo/contracts";

import { ClientError, linuxComputerBrowsers } from "@rakazo/core";
import type { createGroupRepos, createRepos, PrismaClient } from "@rakazo/db";
import {
  acceptSpaceInvite,
  accountPreferencesChangesScope,
  addSpaceMember,
  assertSpaceNotPaused,
  cancelPausedSpaceRuns,
  cancelSpaceInvites,
  computerScopeKey,
  createExternalConversationRepos,
  createSpaceForMember,
  createSpaceInvite,
  fallbackSpaceForMember,
  GUEST_ROLE,
  homeOrganizationId,
  IsolationError,
  inboxOrganizations,
  isOwnerRole,
  isSpaceMember,
  isSpaceOwner,
  leaveSpace,
  listSpaceMembers,
  previewSpaceInvite,
  queueSteeringAfterResume,
  recordAuditEvent,
  removeSpaceMember,
  renameSpaceForMember,
  requireSpaceOwner,
  runAsSystem,
  runAsTenant,
  SPACE_DELETION_CLAIM_TIMEOUT_MS,
  SpaceNotFoundError,
  saveSpacePolicy,
  setSpaceEnrollment,
  setSpacePaused,
  setSpaceSettingOverride,
  spaceSettingOverrides,
  teamComputerUserId,
} from "@rakazo/db";

import { hasChatHistory } from "../account/first-bot.js";
import { rosterAvatarFile } from "../bots/bot-avatar-file.js";
import { otherSpaceOfBot, otherSpaceOfGroup } from "../bots/bot-space.js";
import { invitationRecipientKey, sendInvitationEmail } from "../email/invitation-email.js";
import type { RouterDeps } from "../router.js";
import { listRoutinesDto } from "../routines/routines.js";
import { deleteSpaceWithContent } from "../spaces/space-deletion.js";
import { afterSpaceDeparture } from "../spaces/space-departure.js";
import {
  lockableSpacePolicy,
  spacePolicyOwnTools,
  spacePolicyView,
} from "../spaces/space-policy.js";
import { threadSnapshot } from "../threads/thread-snapshot.js";
import { resolveThreadTarget } from "../threads/thread-target.js";
import type { RouterContext } from "./context.js";
import { meDto } from "./shared.js";

/**
 * Runs `fn` scoped to another of the actor's Spaces. Membership is checked first,
 * so a client-supplied Space id never opens that Space's rows on its own.
 */
async function asMemberOf<T>(
  prisma: PrismaClient,
  actor: Actor,
  spaceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (
    !(await isSpaceMember(prisma, { spaceId, userId: actor.userId }, { includeDeleting: true }))
  ) {
    throw new SpaceNotFoundError();
  }
  await assertSpaceNotPaused(prisma, spaceId);
  return runAsTenant({ spaceId, userId: actor.userId }, fn);
}

class ComputerBrowserUnavailableError extends ClientError {
  constructor() {
    super(
      "BAD_REQUEST",
      "Browser unavailable on this computer provider",
      "COMPUTER_BROWSER_UNAVAILABLE",
    );
  }
}

export function spacesRoutes(ctx: RouterContext) {
  const { deps, repos, groupRepos, authed } = ctx;
  async function browserChoices(actor: Actor) {
    // Private computers always use the deployment provider. Only the Team Computer can override it.
    const choicesFor = async (homeKey?: string) => {
      const kind = (await deps.sandbox.provisionKind?.(homeKey)) ?? deps.sandbox.describe().id;
      return sandboxKindCapabilities(kind).browsers ?? [];
    };
    const primary = await choicesFor();
    if (primary === linuxComputerBrowsers) return primary;
    const userId = await teamComputerUserId(deps.prisma, actor);
    const computer = await deps.prisma.computer.findUnique({
      where: { scopeKey: computerScopeKey({ mode: "team", spaceId: actor.spaceId, userId }) },
      select: { homeKey: true },
    });
    if (!computer) return primary;
    const team = await choicesFor(computer.homeKey);
    return [...primary, ...team.filter(({ id }) => !primary.some((choice) => choice.id === id))];
  }
  /**
   * An owner pauses or resumes their Space: the same order as the admin CLI, with the user as
   * the audit actor. Runs scoped to the target Space so its rows are visible while paused.
   */
  async function setSpacePausedForOwner(actor: Actor, spaceId: string, paused: boolean) {
    if (
      !(await isSpaceMember(
        deps.prisma,
        { spaceId, userId: actor.userId },
        { includeDeleting: true },
      ))
    ) {
      throw new SpaceNotFoundError();
    }
    await requireSpaceOwner(deps.prisma, { spaceId, userId: actor.userId });
    return runAsTenant({ spaceId, userId: actor.userId }, async () => {
      const changed = await setSpacePaused(deps.prisma, spaceId, paused);
      const space = await deps.prisma.space.findUniqueOrThrow({
        where: { id: spaceId },
        select: { id: true, name: true, pausedAt: true },
      });
      if (changed) {
        void deps.events.publishRosterChange?.({ spaceIds: [spaceId] });
        await recordAuditEvent({
          action: paused ? "space.paused" : "space.resumed",
          actor: { type: "user", id: actor.userId },
          spaceId,
          target: { type: "space", id: spaceId, label: space.name },
        });
      }
      if (paused) await cancelPausedSpaceRuns(deps.prisma, deps.events, spaceId);
      else await queueSteeringAfterResume(deps.prisma, spaceId);
      await deps.events.publishSpaceChange?.(spaceId, "runs");
      const pausedAt = paused ? (space.pausedAt?.toISOString() ?? null) : null;
      return { status: paused ? ("paused" as const) : ("active" as const), pausedAt };
    });
  }
  return {
    spaceSettings: {
      browser: authed.spaceSettings.browser.handler(async ({ context: { actor } }) => {
        if (!(await isSpaceOwner(deps.prisma, actor))) return null;
        const choices = await browserChoices(actor);
        const space = await deps.prisma.space.findUniqueOrThrow({
          where: { id: actor.spaceId },
          select: { computerBrowser: true },
        });
        // Private computers can still use a selection after the Team Computer changes provider.
        const current = linuxComputerBrowsers.find((choice) => choice.id === space.computerBrowser);
        if (!choices.length && !current) return null;
        return {
          choices:
            current && !choices.some(({ id }) => id === current.id)
              ? [...choices, current]
              : [...choices],
          current: current?.id ?? null,
        };
      }),
      setBrowser: authed.spaceSettings.setBrowser.handler(async ({ context: { actor }, input }) => {
        await requireSpaceOwner(deps.prisma, actor);
        if (
          input.browser &&
          !(await browserChoices(actor)).some((choice) => choice.id === input.browser)
        )
          throw new ComputerBrowserUnavailableError();
        await deps.prisma.space.update({
          where: { id: actor.spaceId },
          data: { computerBrowser: input.browser },
        });
        await deps.events.publishSpaceChange?.(actor.spaceId, "browserRouting");
        return { ok: true as const };
      }),
      overrides: authed.spaceSettings.overrides.handler(({ context }) =>
        spaceSettingOverrides(deps.prisma, context.actor),
      ),
      setOverride: authed.spaceSettings.setOverride.handler(async ({ context, input }) => {
        const updated = await setSpaceSettingOverride(
          deps.prisma,
          context.actor,
          input.setting,
          input.enabled,
        );
        await deps.events.publishSpaceChange?.(
          accountPreferencesChangesScope(context.actor.userId),
          "preferences",
        );
        return updated;
      }),
    },
    spacePolicy: {
      get: authed.spacePolicy.get.handler(({ context }) =>
        spacePolicyView(deps.prisma, context.actor),
      ),
      save: authed.spacePolicy.save.handler(async ({ context, input }) => {
        const { actor } = context;
        const policy = await lockableSpacePolicy(
          deps.prisma,
          actor,
          await spacePolicyOwnTools(deps.prisma, actor, input),
          () => ctx.chatCatalog(actor, "runnable"),
        );
        await saveSpacePolicy(deps.prisma, actor, policy);
        // Members' open chats read the policy for their limits.
        await deps.events.publishSpaceChange?.(actor.spaceId, "capabilities");
        return spacePolicyView(deps.prisma, context.actor);
      }),
    },
    spaces: {
      list: authed.spaces.list.handler(async ({ context, input }) =>
        spaceNavigationDto(
          deps,
          context.actor,
          repos,
          groupRepos,
          input?.avatarFiles,
          input?.inbox,
        ),
      ),
      // Seeds a Space whose id does not exist yet; the member limit is checked inside.
      create: authed.spaces.create.handler(({ context, input }) =>
        runAsSystem("create a Space for its member", async () => {
          const space = await createSpaceForMember(deps.prisma, {
            currentSpaceId: context.actor.spaceId,
            userId: context.actor.userId,
            name: input.name,
          });
          await recordAuditEvent({
            action: "space.created",
            actor: { type: "user", id: context.actor.userId },
            spaceId: space.id,
            target: { type: "space", id: space.id, label: space.name },
          });
          return {
            id: space.id,
            name: space.name,
            isDefault: false,
            hasContent: false,
            canRename: true,
            canDelete: true,
            botCount: 0,
            bots: [],
            groups: [],
            externalConversations: [],
            botSections: [],
          };
        }),
      ),
      // Pauses or resumes another of the member's Spaces. Unlike the other routes here it must
      // still answer while that Space (or the current one) is paused, so ownership is checked
      // before scoping to the target Space and without the pause guard.
      pause: authed.spaces.pause.handler(({ context, input }) =>
        setSpacePausedForOwner(context.actor, input.spaceId, true),
      ),
      resume: authed.spaces.resume.handler(({ context, input }) =>
        setSpacePausedForOwner(context.actor, input.spaceId, false),
      ),
      // Renames another of the member's Spaces; membership is checked inside.
      rename: authed.spaces.rename.handler(({ context, input }) =>
        asMemberOf(deps.prisma, context.actor, input.spaceId, async () => {
          const renamed = await renameSpaceForMember(deps.prisma, {
            currentSpaceId: context.actor.spaceId,
            userId: context.actor.userId,
            spaceId: input.spaceId,
            name: input.name,
          });
          await recordAuditEvent({
            action: "space.renamed",
            actor: { type: "user", id: context.actor.userId },
            spaceId: renamed.id,
            target: { type: "space", id: renamed.id, label: renamed.name },
          });
          return renamed;
        }),
      ),
      // Acts on the Space being deleted, not the current one, so its teardown sees
      // that Space's rows. Ownership is checked inside.
      remove: authed.spaces.remove.handler(({ context, input }) =>
        asMemberOf(deps.prisma, context.actor, input.spaceId, async () => {
          const space = await deps.prisma.space.findUnique({
            where: { id: input.spaceId },
            select: { organizationId: true, name: true },
          });
          const { activeSpaceId } = await deleteSpaceWithContent(
            deps,
            context.actor,
            input.spaceId,
            context.signal,
          );
          if (space) {
            await recordAuditEvent({
              action: "space.deleted",
              actor: { type: "user", id: context.actor.userId },
              spaceId: input.spaceId,
              organizationId: space.organizationId,
              spaceName: space.name,
              target: { type: "space", id: input.spaceId, label: space.name },
            });
          }
          return { ok: true as const, activeSpaceId };
        }),
      ),
      members: {
        list: authed.spaces.members.list.handler(({ context, input }) =>
          asMemberOf(deps.prisma, context.actor, input.spaceId, () =>
            listSpaceMembers(deps.prisma, {
              spaceId: input.spaceId,
              userId: context.actor.userId,
            }),
          ),
        ),
        setEnrollment: authed.spaces.members.setEnrollment.handler(({ context, input }) =>
          asMemberOf(deps.prisma, context.actor, input.spaceId, async () => {
            const userIds = await setSpaceEnrollment(deps.prisma, {
              ...input,
              userId: context.actor.userId,
            });
            if (userIds)
              void deps.events?.publishRosterChange?.({ spaceIds: [input.spaceId], userIds });
            return { ok: true as const };
          }),
        ),
        add: authed.spaces.members.add.handler(({ context, input }) =>
          asMemberOf(deps.prisma, context.actor, input.spaceId, async () => {
            const added = await addSpaceMember(deps.prisma, {
              spaceId: input.spaceId,
              userId: context.actor.userId,
              memberUserId: input.userId,
            });
            if (added)
              await recordAuditEvent({
                action: "space.member.added",
                actor: { type: "user", id: context.actor.userId },
                spaceId: input.spaceId,
                target: { type: "user", id: input.userId },
              });
            return { ok: true as const };
          }),
        ),
        remove: authed.spaces.members.remove.handler(({ context, input }) =>
          asMemberOf(deps.prisma, context.actor, input.spaceId, async () => {
            const departure = await removeSpaceMember(deps, {
              spaceId: input.spaceId,
              userId: context.actor.userId,
              memberUserId: input.userId,
            });
            await recordAuditEvent({
              action: "space.member.removed",
              actor: { type: "user", id: context.actor.userId },
              spaceId: input.spaceId,
              target: { type: "user", id: input.userId },
            });
            await afterSpaceDeparture(
              deps,
              { spaceId: input.spaceId, userId: context.actor.userId },
              departure,
              input.userId,
            );
            return { ok: true as const };
          }),
        ),
        leave: authed.spaces.members.leave.handler(({ context, input }) =>
          asMemberOf(deps.prisma, context.actor, input.spaceId, async () => {
            const departure = await leaveSpace(deps, {
              spaceId: input.spaceId,
              userId: context.actor.userId,
            });
            await recordAuditEvent({
              action: "space.member.left",
              actor: { type: "user", id: context.actor.userId },
              spaceId: input.spaceId,
            });
            await afterSpaceDeparture(
              deps,
              { spaceId: input.spaceId, userId: context.actor.userId },
              departure,
            );
            const activeSpaceId =
              input.spaceId === context.actor.spaceId
                ? await fallbackSpaceForMember(deps.prisma, context.actor.userId)
                : context.actor.spaceId;
            if (!activeSpaceId) throw new ORPCError("NOT_FOUND");
            return { ok: true as const, activeSpaceId };
          }),
        ),
      },
      invites: {
        // Ownership is checked inside. An email's daily limits count the security log, and its
        // language is the invitee's, neither of which a Space's scope can see.
        create: authed.spaces.invites.create.handler(({ context, input }) =>
          asMemberOf(deps.prisma, context.actor, input.spaceId, () =>
            runAsSystem("invite someone to a Space", async () => {
              const invite = await createSpaceInvite(deps.prisma, {
                spaceId: input.spaceId,
                userId: context.actor.userId,
                ...(input.email
                  ? {
                      email: {
                        address: input.email,
                        sendsEmail: Boolean(deps.email),
                        recipientKey: invitationRecipientKey(deps),
                      },
                    }
                  : {}),
              });
              await recordAuditEvent({
                action: "space.invite.created",
                actor: { type: "user", id: context.actor.userId },
                spaceId: input.spaceId,
              });
              const url = new URL(`/invite/${invite.token}`, deps.env.webOrigin).toString();
              const { email } = invite;
              const emailed = email
                ? await sendInvitationEmail(deps, context.actor.userId, email.to, (locale) =>
                    spaceInvitationEmail(email.to, { ...email, url }, locale),
                  )
                : false;
              return {
                url,
                expiresAt: invite.expiresAt.toISOString(),
                ...(input.email ? { emailed } : {}),
              };
            }),
          ),
        ),
        // The invitee is not a member yet, so these look the Space up by the link alone.
        preview: authed.spaces.invites.preview.handler(({ context, input }) =>
          previewSpaceInvite(deps.prisma, {
            token: input.token,
            userId: context.actor.userId,
            requireVerifiedEmail: Boolean(deps.email),
          }),
        ),
        accept: authed.spaces.invites.accept.handler(async ({ context, input }) => {
          const accepted = await acceptSpaceInvite(deps.prisma, {
            token: input.token,
            userId: context.actor.userId,
            requireVerifiedEmail: Boolean(deps.email),
          });
          if (accepted.joined) {
            void deps.events?.publishOrganizationChange?.(accepted.organizationId);
            await recordAuditEvent({
              action: "space.member.joined",
              actor: { type: "user", id: context.actor.userId },
              spaceId: accepted.spaceId,
            });
          }
          return { spaceId: accepted.spaceId };
        }),
        cancel: authed.spaces.invites.cancel.handler(({ context, input }) =>
          asMemberOf(deps.prisma, context.actor, input.spaceId, async () => {
            await cancelSpaceInvites(deps.prisma, {
              spaceId: input.spaceId,
              userId: context.actor.userId,
            });
            await recordAuditEvent({
              action: "space.invites.cancelled",
              actor: { type: "user", id: context.actor.userId },
              spaceId: input.spaceId,
            });
            return { ok: true as const };
          }),
        ),
      },
    },
    bootstrap: authed.bootstrap.handler(async ({ context, input }) => {
      const actor = context.actor;
      // When the caller already names a bot, load its thread and routines concurrently with
      // roster/me instead of waiting for the full space navigation waterfall first.
      const eagerRequested = input.botId
        ? Promise.all([
            resolveThreadTarget(deps.prisma, actor, { botId: input.botId }).then((target) =>
              threadSnapshot(deps, target, actor.userId),
            ),
            listRoutinesDto(deps, actor, input.botId),
          ]).then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          )
        : null;
      const [me, navigation, archivedBots, archivedGroups] = await Promise.all([
        meDto(deps, actor),
        spaceNavigationDto(deps, actor, repos, groupRepos, true, input.inbox),
        repos.listBots(actor, { archived: true }),
        groupRepos.listGroups(actor, { archived: true }),
      ]);
      const { bots, groups, botSections } = navigation.current;
      const requested = bots.find((bot) => bot.id === input.botId);
      const botSpaceId =
        input.botId && !requested
          ? await otherSpaceOfBot(deps.prisma, actor, input.botId)
          : undefined;
      const groupSpaceId =
        input.groupId && !groups.some((group) => group.id === input.groupId)
          ? await otherSpaceOfGroup(deps.prisma, actor, input.groupId)
          : undefined;
      const active = requested ?? bots[0];
      let eagerResult:
        | readonly [
            Awaited<ReturnType<typeof threadSnapshot>>,
            Awaited<ReturnType<typeof listRoutinesDto>>,
          ]
        | null = null;
      if (requested && eagerRequested) {
        const settled = await eagerRequested;
        if (settled.ok && settled.value[0].threadId === requested.threadId) {
          eagerResult = settled.value;
        } else if (!settled.ok && !(settled.error instanceof IsolationError)) {
          throw settled.error;
        }
      }
      const [thread, routines] = eagerResult
        ? eagerResult
        : active
          ? await Promise.all([
              resolveThreadTarget(deps.prisma, actor, { botId: active.id }).then((target) =>
                threadSnapshot(deps, target, actor.userId),
              ),
              listRoutinesDto(deps, actor, active.id),
            ])
          : [null, []];
      const rewriteArchived = !context.spacePaused;
      return {
        me,
        bots,
        groups,
        botSections,
        archivedBots: rewriteArchived
          ? archivedBots.map((bot) => ({
              ...bot,
              color: rosterAvatarFile(actor.spaceId, bot.id, bot.color),
            }))
          : archivedBots,
        archivedGroups: rewriteArchived
          ? archivedGroups.map((group) => ({
              ...group,
              members: group.members.map((member) => ({
                ...member,
                color: rosterAvatarFile(actor.spaceId, member.botId, member.color),
              })),
            }))
          : archivedGroups,
        thread,
        routines,
        spaces: navigation.spaces,
        firstBotDue: navigation.firstBotDue,
        ...(botSpaceId ? { botSpaceId } : {}),
        ...(groupSpaceId ? { groupSpaceId } : {}),
      };
    }),
  };
}

// Lists every Space the member belongs to, with each one's bots and threads, so it
// reads across Spaces. Every query below is limited to the member's Spaces.
function spaceNavigationDto(
  deps: RouterDeps,
  actor: Actor,
  repos: ReturnType<typeof createRepos>,
  groupRepos: ReturnType<typeof createGroupRepos>,
  avatarFiles = false,
  inbox = false,
): Promise<SpaceNavigation> {
  return runAsSystem("space navigation across the member's Spaces", () =>
    memberSpaceNavigation(deps, actor, repos, groupRepos, avatarFiles, inbox),
  );
}

function withAvatarFiles(navigation: SpaceNavigation): SpaceNavigation {
  function roster<
    T extends {
      id: string;
      paused?: boolean;
      bots: { id: string; color: string }[];
      groups: SpaceNavigation["spaces"][number]["groups"];
    },
  >(space: T): T {
    // The roster remains readable in a paused Space, but its avatar file route is closed.
    if (space.paused) return space;
    return {
      ...space,
      bots: space.bots.map((bot) => ({
        ...bot,
        color: rosterAvatarFile(space.id, bot.id, bot.color),
      })),
      groups: space.groups.map((group) => ({
        ...group,
        members: group.members.map((member) => ({
          ...member,
          color: rosterAvatarFile(space.id, member.botId, member.color),
        })),
      })),
    };
  }
  return {
    ...navigation,
    current: roster(navigation.current),
    spaces: navigation.spaces.map(roster),
  };
}

async function memberSpaceNavigation(
  deps: RouterDeps,
  actor: Actor,
  repos: ReturnType<typeof createRepos>,
  groupRepos: ReturnType<typeof createGroupRepos>,
  avatarFiles: boolean,
  inbox: boolean,
): Promise<SpaceNavigation> {
  const organizationId = await homeOrganizationId(deps.prisma, actor);
  const organizations = inbox
    ? await inboxOrganizations(deps.prisma, actor.userId, organizationId)
    : undefined;
  const memberships = await deps.prisma.spaceMember.findMany({
    where: {
      userId: actor.userId,
      OR: [
        { organizationId: organizations ? { in: [...organizations.keys()] } : organizationId },
        { member: { role: GUEST_ROLE } },
      ],
    },
    select: {
      spaceId: true,
      organizationId: true,
      role: true,
      space: {
        select: {
          name: true,
          isDefault: true,
          deletingAt: true,
          pausedAt: true,
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });
  const spaceIds = memberships.map((membership) => membership.spaceId);
  const ownsDefault = memberships.some(
    (m) => m.spaceId === actor.spaceId && m.space.isDefault && isOwnerRole(m.role),
  );
  const inactiveSpaceIds = spaceIds.filter((spaceId) => spaceId !== actor.spaceId);
  const [
    currentBots,
    currentGroups,
    inactiveBots,
    inactiveGroups,
    botSections,
    externalConversations,
    contentBots,
    contentGroups,
    deletedBots,
    guestSpaces,
    memberCounts,
  ] = await Promise.all([
    repos.listBots(actor),
    groupRepos.listGroups(actor),
    repos.listSpaceBotsForSpaces(inactiveSpaceIds, actor.userId),
    groupRepos.listSpaceGroupsForSpaces(inactiveSpaceIds, actor.userId),
    repos.listBotSectionsForSpaces(spaceIds),
    createExternalConversationRepos(deps.prisma).listForSpaces(spaceIds, actor.userId),
    // Active-only navigation lists miss archived content in other spaces; count any
    // bot/group in the actor's spaces (including another member's) so a shared
    // non-empty space cannot look empty for onboarding redirects.
    deps.prisma.bot.groupBy({
      by: ["spaceId"],
      where: { spaceId: { in: spaceIds } },
      _count: { _all: true },
    }),
    deps.prisma.chatGroup.findMany({
      where: { spaceId: { in: spaceIds } },
      select: { spaceId: true },
      distinct: ["spaceId"],
    }),
    // A Space whose bots were all deleted was used, so it is not sent back to onboarding.
    deps.prisma.botDeletion.groupBy({
      by: ["spaceId"],
      where: { spaceId: { in: spaceIds } },
    }),
    // Spaces someone from outside their organization belongs to, marked so nobody shares
    // there unaware.
    deps.prisma.spaceMember.findMany({
      where: { spaceId: { in: spaceIds }, member: { role: GUEST_ROLE } },
      select: { spaceId: true },
      distinct: ["spaceId"],
    }),
    deps.prisma.spaceMember.groupBy({
      by: ["spaceId"],
      where: { spaceId: { in: spaceIds } },
      _count: { _all: true },
    }),
  ]);
  const withGuests = new Set(guestSpaces.map((row) => row.spaceId));
  const spaceMemberCounts = new Map(memberCounts.map((row) => [row.spaceId, row._count._all]));
  const botCounts = new Map(contentBots.map((row) => [row.spaceId, row._count._all]));
  const spacesWithContent = new Set([
    ...contentBots.map((row) => row.spaceId),
    ...contentGroups.map((row) => row.spaceId),
    ...deletedBots.map((row) => row.spaceId),
  ]);
  const currentMembership = memberships.find((membership) => membership.spaceId === actor.spaceId);
  if (!currentMembership) throw new IsolationError();
  const botsBySpace = partitionBySpace([...currentBots, ...inactiveBots]);
  const groupsBySpace = partitionBySpace([...currentGroups, ...inactiveGroups]);
  const sectionsBySpace = partitionBySpace(botSections);
  const botsFor = (spaceId: string) => botsBySpace.get(spaceId) ?? [];
  const groupsFor = (spaceId: string) => groupsBySpace.get(spaceId) ?? [];
  const sectionsFor = (spaceId: string) => sectionsBySpace.get(spaceId) ?? [];
  const staleClaimBefore = new Date(Date.now() - SPACE_DELETION_CLAIM_TIMEOUT_MS);

  // Only an account with nothing in sight is worth the wider look at its own Spaces.
  const firstBotDue =
    ownsDefault && spacesWithContent.size === 0 && !(await hasChatHistory(deps.prisma, actor));

  const membershipCounts = new Map<string, number>();
  for (const { organizationId } of memberships) {
    membershipCounts.set(organizationId, (membershipCounts.get(organizationId) ?? 0) + 1);
  }

  const navigation: SpaceNavigation = {
    firstBotDue,
    current: {
      id: actor.spaceId,
      name: currentMembership.space.name,
      ...(currentMembership.space.pausedAt && { paused: true }),
      pausedAt: currentMembership.space.pausedAt?.toISOString() ?? null,
      bots: currentBots,
      groups: currentGroups,
      externalConversations: externalConversations.filter(
        (conversation) => conversation.spaceId === actor.spaceId,
      ),
      botSections: sectionsFor(actor.spaceId),
    },
    spaces: memberships.map((membership) => {
      const spaceBots = botsFor(membership.spaceId);
      const spaceGroups = groupsFor(membership.spaceId);
      const owner = isOwnerRole(membership.role);
      return {
        id: membership.spaceId,
        name: membership.space.name,
        inboxOrganizationId:
          inbox &&
          (membership.organizationId === organizationId ||
            organizations?.has(membership.organizationId))
            ? membership.organizationId
            : undefined,
        inboxOrganization: organizations?.get(membership.organizationId),
        // Another person's default Space is not this member's default.
        isDefault: membership.space.isDefault && owner,
        hasContent: spacesWithContent.has(membership.spaceId),
        shared: (spaceMemberCounts.get(membership.spaceId) ?? 0) > 1,
        hasGuests: withGuests.has(membership.spaceId),
        inHomeOrganization: membership.organizationId === organizationId,
        paused: Boolean(membership.space.pausedAt),
        pausedAt: membership.space.pausedAt?.toISOString() ?? null,
        botCount: botCounts.get(membership.spaceId) ?? 0,
        canRename: owner && membership.space.deletingAt === null,
        canDelete:
          owner &&
          !membership.space.isDefault &&
          (membershipCounts.get(membership.organizationId) ?? 0) > 1 &&
          (membership.space.deletingAt === null || membership.space.deletingAt < staleClaimBefore),
        bots: spaceBots.map((bot) => ({
          id: bot.id,
          isPrimary: bot.isPrimary,
          parentBotId: bot.parentBotId,
          spaceId: bot.spaceId,
          name: bot.name,
          title: "",
          color: bot.color,
          avatarSet: bot.avatarSet,
          notifyOnFinish: bot.notifyOnFinish,
          pinned: bot.pinned,
          sectionId: bot.sectionId,
          unread: bot.unread,
          snoozedUntil: bot.snoozedUntil,
          muted: bot.muted,
          preview: bot.preview,
          status: bot.status,
          threadStatus: bot.threadStatus,
          runErrorId: bot.runErrorId,
          updatedAt: bot.updatedAt,
          conversationMode: bot.conversationMode,
          canEdit: bot.canEdit,
          canManageAccess: bot.canManageAccess,
        })),
        groups: spaceGroups.map((group) => ({
          id: group.id,
          spaceId: group.spaceId,
          name: group.name,
          pinned: group.pinned,
          sectionId: group.sectionId,
          members: group.members,
          preview: group.preview,
          unread: group.unread,
          snoozedUntil: group.snoozedUntil,
          muted: group.muted,
          canDelete: group.canDelete,
          updatedAt: group.updatedAt,
        })),
        externalConversations: externalConversations.filter(
          (conversation) => conversation.spaceId === membership.spaceId,
        ),
        botSections: sectionsFor(membership.spaceId),
      };
    }),
  };
  return avatarFiles ? withAvatarFiles(navigation) : navigation;
}

function partitionBySpace<T extends { spaceId: string }>(rows: T[]): Map<string, T[]> {
  const partitioned = new Map<string, T[]>();
  for (const row of rows) {
    const spaceRows = partitioned.get(row.spaceId) ?? [];
    spaceRows.push(row);
    partitioned.set(row.spaceId, spaceRows);
  }
  return partitioned;
}
