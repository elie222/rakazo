import type { Actor } from "@rakazo/contracts";
import type { RosterChange } from "@rakazo/db";

type RosterScope = (actor: Actor, input: unknown, output: unknown) => RosterChange;

const field = (value: unknown, key: string): string | undefined => {
  const found =
    value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  return typeof found === "string" ? found : undefined;
};
const ids = (...values: (string | undefined)[]) => values.filter((value) => value !== undefined);

const actorSpace: RosterScope = (actor) => ({ spaceIds: [actor.spaceId] });
const actorOnly: RosterScope = (actor) => ({ userIds: [actor.userId] });
const namedSpace: RosterScope = (actor, input) => ({
  spaceIds: ids(field(input, "spaceId")),
  userIds: [actor.userId],
});

/**
 * Procedures that change what `spaces.list` returns, and who sees the change. Chat activity
 * (messages, runs, unread from a reply) reaches the roster through each chat's own events. One
 * table, so a new roster mutation is signalled by adding a line here.
 */
export const ROSTER_PROCEDURES: Record<string, RosterScope> = {
  "bots.create": actorSpace,
  "botAvatars.createDesigner": actorSpace,
  "bots.importCreate": actorSpace,
  "bots.importMany": actorSpace,
  "bots.importGroups": actorSpace,
  "bots.createFromTemplate": actorSpace,
  "bots.duplicate": actorSpace,
  "bots.reorder": actorSpace,
  // A bot's notify switch is each member's own mute, so a save of only that tells only them; a
  // mixed save tells the Space about the shared fields and the member about their own mute.
  "bots.update": (actor, input) => {
    if (!input || typeof input !== "object") return actorSpace(actor, input, undefined);
    const changed = Object.entries(input).filter(([, value]) => value !== undefined);
    const mutes = changed.some(([key]) => key === "notifyOnFinish");
    const shares = changed.some(([key]) => key !== "botId" && key !== "notifyOnFinish");
    if (!mutes) return actorSpace(actor, input, undefined);
    return shares
      ? { spaceIds: [actor.spaceId], userIds: [actor.userId] }
      : actorOnly(actor, input, undefined);
  },
  "bots.distribute": (actor, input) => ({
    spaceIds: [actor.spaceId],
    userIds: ids(field(input, "userId")),
  }),
  "bots.setAccess": actorSpace,
  "bots.restoreInstructions": actorSpace,
  "bots.setComputer": actorSpace,
  "bots.archive": actorSpace,
  "bots.restore": actorSpace,
  "bots.remove": actorSpace,
  "bots.rotateWebhookSecret": actorSpace,
  "bots.ensureWebhookSecret": actorSpace,
  "onboarding.firstBot": actorSpace,
  "groups.create": actorSpace,
  "groups.duplicate": actorSpace,
  "groups.update": actorSpace,
  "groups.archive": actorSpace,
  "groups.restore": actorSpace,
  "groups.remove": actorSpace,
  "botSections.create": actorSpace,
  "botSections.update": actorSpace,
  "botSections.remove": actorSpace,
  "externalConversations.updatePolicy": actorSpace,
  "organizations.create": actorOnly,
  "organizations.remove": actorOnly,
  "threads.markRead": actorOnly,
  "threads.markUnread": actorOnly,
  "threads.snooze": actorOnly,
  "threads.mute": actorOnly,
  "spaces.create": actorOnly,
  "spaces.rename": namedSpace,
  "spaces.remove": namedSpace,
  "spaces.members.leave": namedSpace,
  "spaces.members.add": (actor, input) => ({
    spaceIds: ids(field(input, "spaceId")),
    userIds: ids(actor.userId, field(input, "userId")),
  }),
  "organizations.members.remove": (actor, input) => ({
    userIds: ids(actor.userId, field(input, "userId")),
  }),
  "organizations.invitations.accept": actorOnly,
  "spaces.members.remove": (actor, input) => ({
    spaceIds: ids(field(input, "spaceId")),
    userIds: ids(actor.userId, field(input, "userId")),
  }),
  "spaces.invites.accept": (actor, _input, output) => ({
    spaceIds: ids(field(output, "spaceId")),
    userIds: [actor.userId],
  }),
};

export function rosterChangeFor(
  path: readonly string[],
  actor: Actor,
  input: unknown,
  output: unknown,
): RosterChange | undefined {
  const key = path.join(".");
  if (!Object.hasOwn(ROSTER_PROCEDURES, key)) return undefined;
  return ROSTER_PROCEDURES[key]?.(actor, input, output);
}
