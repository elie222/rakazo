import type { Actor, ThreadSnapshot } from "@rakazo/contracts";
import { hasMentionToken, namesOnlyPeople, personMentionName } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { otherSpaceMembers } from "@rakazo/db";

type MentionInput = string | { kind: string; id: string };
type SpaceMembers = Pick<Prisma.TransactionClient, "spaceMember">;

/** The other people in the Space, whom a message in its chats can name with `@`. */
export function mentionablePeople(
  db: SpaceMembers,
  actor: Pick<Actor, "spaceId" | "userId">,
): Promise<NonNullable<ThreadSnapshot["people"]>> {
  return otherSpaceMembers(db, { spaceId: actor.spaceId, userId: actor.userId });
}

/** The ids a send's person chips name, as sent: unchecked until matched against the Space. */
function personMentionIds(mentions: readonly MentionInput[] | undefined): string[] {
  const ids = new Set<string>();
  for (const mention of mentions ?? []) {
    if (typeof mention !== "string" && mention.kind === "person") ids.add(mention.id);
  }
  return [...ids];
}

/**
 * The people a send names: each has a chip, is in the Space, and is named in the saved text. A
 * chip for anyone else counts for nothing, so it never alerts them.
 */
export async function mentionedPeople(
  db: SpaceMembers,
  actor: Pick<Actor, "spaceId" | "userId">,
  mentions: readonly MentionInput[] | undefined,
  text: string,
): Promise<Array<{ userId: string; name: string }>> {
  const ids = personMentionIds(mentions);
  if (!ids.length) return [];
  const people = await otherSpaceMembers(db, { ...actor, among: ids });
  return people
    .map((person) => ({ userId: person.userId, name: personMentionName(person.name) }))
    .filter((person) => hasMentionToken(text, person.name));
}

/** Whether every chip a send carries names a person, so it may be for people alone. */
function chipsNameOnlyPeople(mentions: readonly MentionInput[] | undefined): boolean {
  return Boolean(
    mentions?.length &&
      mentions.every((mention) => typeof mention !== "string" && mention.kind === "person"),
  );
}

/**
 * Whether a send is for people alone, so it alerts them and starts no run: it names someone
 * else in the Space with a chip, carries no other chip, and its text names no bot.
 */
export function sendsOnlyToPeople(
  input: { text?: string; mentions?: readonly MentionInput[] },
  peopleNames: readonly string[],
  bots: { names: readonly string[]; inGroup: boolean },
): boolean {
  return (
    chipsNameOnlyPeople(input.mentions) &&
    namesOnlyPeople({
      text: input.text ?? "",
      peopleNames,
      botNames: bots.names,
      inGroup: bots.inGroup,
    })
  );
}
