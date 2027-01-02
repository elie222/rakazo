import { createHash } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

type Owner = Pick<Actor, "userId" | "spaceId">;
type Member = { id: string; aiConsentReset: number };

export function consentChanged(): never {
  throw new ClientError("CONFLICT", "AI data sharing changed. Review it again.");
}

// The opaque scope travels through existing clients. A prompt may still approve
// another key from the same disclosure after the first key has been answered.
function scope(member: Member, revision: number, pageId?: string) {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([member.id, member.aiConsentReset, revision, pageId, AI_DISCLOSURE_VERSION]),
    )
    .digest("hex");
  return `${revision}.${digest}`;
}

function decisions(db: Pick<PrismaClient, "aiDataDecision">, { userId, spaceId }: Owner) {
  return db.aiDataDecision.findMany({
    where: { userId, spaceId },
    select: { recipientKey: true, decision: true, version: true, revision: true },
  });
}

function latest(rows: { revision: number }[]) {
  return rows.reduce((max, row) => Math.max(max, row.revision), 0);
}

export async function readAiDecisions(db: PrismaClient, actor: Owner, pageId?: string) {
  const member = await db.spaceMember.findFirstOrThrow({
    where: { userId: actor.userId, spaceId: actor.spaceId },
    select: { id: true, aiConsentReset: true },
  });
  const rows = await decisions(db, actor);
  return {
    scope: scope(member, latest(rows), pageId),
    // In a page's place, so that no approval saved under an earlier scope matches it.
    liveScope: scope(member, 0, "live"),
    choices: new Map(
      rows
        .filter((row) => row.version === AI_DISCLOSURE_VERSION)
        .map((row) => [row.recipientKey, row.decision]),
    ),
  };
}

type Change =
  | {
      decision: "ALLOWED" | "DECLINED";
      keys: string[];
      scope: string;
      version: string;
      pageId?: string;
    }
  | { decision: "UNANSWERED"; key: string | null };

export async function writeAiDecision(db: PrismaClient, { userId, spaceId }: Owner, input: Change) {
  const owner = { userId, spaceId };
  await db.$transaction(async (tx) => {
    // Serialize even the first answer and withdrawal of a never-answered key.
    const [member] = await tx.$queryRaw<Member[]>`
      SELECT id, "aiConsentReset" FROM space_members
      WHERE "userId" = ${userId} AND "spaceId" = ${spaceId} FOR NO KEY UPDATE`;
    if (!member) consentChanged();
    if (input.decision === "UNANSWERED") {
      // Invalidate outstanding prompts and Live approvals, even when there were no saved choices.
      await tx.spaceMember.update({
        where: { id: member.id },
        data: { aiConsentReset: { increment: 1 } },
      });
      if (input.key === null) {
        await tx.aiDataDecision.updateMany({
          where: owner,
          data: { decision: "UNANSWERED", revision: { increment: 1 } },
        });
        return;
      }
    }
    const rows = await decisions(tx, owner);
    const revision = latest(rows);
    const keys = new Set(input.decision === "UNANSWERED" ? [input.key!] : input.keys);
    if (input.decision !== "UNANSWERED") {
      const seen = Number(input.scope.split(".", 1)[0]);
      if (
        input.version !== AI_DISCLOSURE_VERSION ||
        !Number.isSafeInteger(seen) ||
        seen < 0 ||
        seen > revision ||
        input.scope !== scope(member, seen, input.pageId) ||
        rows.some((row) => keys.has(row.recipientKey) && row.revision > seen)
      )
        consentChanged();
    }
    const data = {
      decision: input.decision,
      version: AI_DISCLOSURE_VERSION,
      revision: revision + 1,
    };
    for (const recipientKey of keys) {
      const identity = { ...owner, recipientKey };
      await tx.aiDataDecision.upsert({
        where: { userId_spaceId_recipientKey: identity },
        create: { ...identity, ...data },
        update: data,
      });
    }
  });
}
