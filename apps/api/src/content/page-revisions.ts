import type { JobPublisher } from "@rakazo/adapter-kit";
import {
  pageRevisionAuthorized,
  pageRevisionCommentIds,
  pageRevisionJob,
  pageRevisionRequestSelect,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  canPageRequestRevision,
  IsolationError,
  pageImagesNamedIn,
  pageRevisionPendingCutoff,
  pageVersionImages,
  signalPage,
  verifiedPageAccount,
} from "@rakazo/db";
import { pageAbilities } from "@rakazo/page-kit/validate";
import type { RouterDeps } from "../router.js";
import { readPageReview, StalePageReviewError, writePageReview } from "./page-collaboration.js";

type DraftInput = { pageId: string; requestId: string };
type Services = { prisma: PrismaClient; events: ThreadEvents };

const MAX_OWNER_REQUESTS_PER_DAY = 10;
const MAX_SHARED_REQUESTS_PER_DAY = 5;
const MAX_REQUESTS_PER_REVIEWER_PER_DAY = 3;
const MAX_COMMENTS_PER_DRAFT = 20;
const DAY_MS = 86_400_000;

export async function getPageRevisionRecipient(deps: RouterDeps, actor: Actor, pageId: string) {
  if (!deps.pageRevisions)
    throw new ClientError("SERVICE_UNAVAILABLE", "Page revisions are unavailable");
  const scope = await readPageReview(deps.prisma, actor, pageId, async (tx, { page }) => {
    if (!page.bot || !(await canPageRequestRevision(tx, page))) throw new IsolationError();
    return { spaceId: page.spaceId, userId: page.userId, botId: page.bot.id };
  });
  return deps.pageRevisions.recipient(pageId, scope);
}

export async function askPageRevision(
  {
    prisma,
    events,
    jobs,
    start,
  }: Services & {
    jobs: JobPublisher;
    start: (id: string) => void;
  },
  actor: Actor,
  input: { pageId: string } & ({ commentId: string; retryOf?: string } | { all: true }),
) {
  const { pageId } = input;
  const id = await writePageReview(prisma, actor, pageId, async (tx, { page, owner, grant }) => {
    const pendingCutoff = pageRevisionPendingCutoff();
    const askable = {
      pageId,
      version: page.currentVersion,
      resolvedAt: null,
      ...(owner ? {} : { authorId: actor.userId }),
    };
    const openIds = async (ids?: string[]) =>
      (
        await tx.pageComment.findMany({
          where: { ...askable, ...(ids ? { id: { in: ids } } : {}) },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { id: true },
        })
      ).map(({ id }) => id);
    let commentId: string;
    let commentIds: string[] = [];
    let retryOf: string | undefined;
    let previous: Prisma.PageRevisionRequestGetPayload<{
      select: typeof pageRevisionRequestSelect;
    }> | null = null;
    if ("all" in input) {
      const open = await openIds();
      // Like a single ask, leave out comments a published draft already answered.
      const latest = new Map(
        (
          await tx.pageRevisionRequest.findMany({
            where: { OR: [{ commentId: { in: open } }, { commentIds: { hasSome: open } }] },
            orderBy: { createdAt: "asc" },
            select: { commentId: true, commentIds: true, status: true },
          })
        ).flatMap((request) => pageRevisionCommentIds(request).map((id) => [id, request.status])),
      );
      // The oldest comments go first so the rest stay open for the next ask.
      commentIds = open
        .filter((id) => latest.get(id) !== "published")
        .slice(0, MAX_COMMENTS_PER_DRAFT);
      const newest = commentIds.at(-1);
      if (!newest) throw new ClientError("CONFLICT", "There are no open comments to revise");
      commentId = newest;
      if (commentIds.length < 2) commentIds = [];
    } else {
      ({ commentId, retryOf } = input);
      const comment = await tx.pageComment.findFirst({
        where: { id: commentId, pageId, ...(owner ? {} : { authorId: actor.userId }) },
        select: { version: true, resolvedAt: true },
      });
      if (!comment || comment.version < (grant?.firstVersion ?? 1)) throw new IsolationError();
      previous = await tx.pageRevisionRequest.findFirst({
        where: { OR: [{ commentId }, { commentIds: { has: commentId } }] },
        orderBy: { createdAt: "desc" },
        select: pageRevisionRequestSelect,
      });
      if (previous && !retryOf) return null;
      if (retryOf && retryOf !== previous?.id) {
        const replay = await tx.pageRevisionRequest.findFirst({
          where: { retryOf, OR: [{ commentId }, { commentIds: { has: commentId } }] },
          select: { id: true },
        });
        if (replay) return null;
        throw new ClientError("CONFLICT", "The bot request changed");
      }
      // A retry of this shared draft already left this comment out, so this ask starts anew.
      if (retryOf && (await tx.pageRevisionRequest.findUnique({ where: { retryOf } })))
        retryOf = undefined;
      if (page.currentVersion !== comment.version) throw new StalePageReviewError();
      if (comment.resolvedAt) throw new ClientError("CONFLICT", "Reopen this comment first");
      if (previous?.status === "published") return null;
      // Retrying a draft for several comments asks again for those still open.
      if (previous?.commentIds.length) {
        commentIds = await openIds(pageRevisionCommentIds(previous));
        if (commentIds.length < 2) commentIds = [];
        else commentId = commentIds.at(-1)!;
      }
    }
    if (previous && (previous.status === "pending" || previous.status === "ready")) {
      const expired = previous.status === "pending" && previous.createdAt < pendingCutoff;
      if (!expired && (await pageRevisionAuthorized(tx, previous))) return null;
      await tx.pageRevisionRequest.update({
        where: { id: previous.id },
        data: { status: expired ? "failed" : "cancelled", draftCode: null, draftSource: null },
      });
    }
    const active = await tx.pageRevisionRequest.findFirst({
      where: {
        comment: { pageId, version: page.currentVersion, resolvedAt: null },
        OR: [{ status: "pending", createdAt: { gte: pendingCutoff } }, { status: "ready" }],
        AND: {
          OR: [
            { grantId: null },
            {
              grantId: {
                in: (
                  await tx.pageGrant.findMany({
                    where: { pageId, user: verifiedPageAccount },
                    select: { id: true },
                  })
                ).map(({ id }) => id),
              },
            },
          ],
        },
      },
      select: { id: true },
    });
    if (active)
      throw new ClientError("CONFLICT", "This revision already has a bot request in progress");
    const last = await tx.pageRevisionRequest.findFirst({
      where: { comment: { pageId } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    const recent = { comment: { pageId }, createdAt: { gte: new Date(Date.now() - DAY_MS) } };
    const count = await tx.pageRevisionRequest.count({
      where: { ...recent, requesterId: owner ? page.userId : { not: page.userId } },
    });
    if (count >= (owner ? MAX_OWNER_REQUESTS_PER_DAY : MAX_SHARED_REQUESTS_PER_DAY))
      throw new ClientError("TOO_MANY_REQUESTS", "The daily revision limit has been reached");
    if (!owner) {
      const requested = await tx.pageRevisionRequest.count({
        where: { ...recent, requesterId: actor.userId },
      });
      if (requested >= MAX_REQUESTS_PER_REVIEWER_PER_DAY)
        throw new ClientError(
          "TOO_MANY_REQUESTS",
          "You've reached your daily revision limit for this page",
        );
    }
    const request = await tx.pageRevisionRequest.create({
      data: {
        commentId,
        commentIds,
        retryOf,
        requesterId: actor.userId,
        consentSpaceId: actor.spaceId,
        grantId: grant?.id,
        // Writes are serialized per page. Keep its requests in order even when two share a millisecond.
        createdAt: new Date(Math.max(Date.now(), (last?.createdAt.getTime() ?? 0) + 1)),
      },
      select: pageRevisionRequestSelect,
    });
    if (!(await pageRevisionAuthorized(tx, request))) throw new IsolationError();
    await jobs.enqueueIn(tx, pageRevisionJob(request.id, true));
    return request.id;
  });
  if (id) {
    start(id);
    await signalPage(prisma, events, pageId);
  }
  return { ok: true as const };
}

async function loadDraft(tx: Prisma.TransactionClient, { pageId, requestId }: DraftInput) {
  const request = await tx.pageRevisionRequest.findFirst({
    where: { id: requestId, comment: { pageId } },
    select: {
      ...pageRevisionRequestSelect,
      draftCode: true,
      draftSource: true,
      resultVersion: true,
    },
  });
  if (!request) throw new IsolationError();
  return request;
}

async function requireReadyDraft(
  tx: Prisma.TransactionClient,
  request: Awaited<ReturnType<typeof loadDraft>>,
) {
  if (request.comment.page.currentVersion !== request.comment.version)
    throw new StalePageReviewError();
  if (!(await pageRevisionAuthorized(tx, request))) throw new IsolationError();
  if (request.status !== "ready" || !request.draftCode || !request.draftSource)
    throw new ClientError("CONFLICT", "The bot draft isn't ready");
  const base = await tx.pageVersion.findUnique({
    where: {
      pageId_version: { pageId: request.comment.page.id, version: request.comment.version },
    },
    select: { id: true, images: true },
  });
  const images = pageImagesNamedIn(
    base ? pageVersionImages(base, "reject") : {},
    request.draftSource,
  );
  return { code: request.draftCode, source: request.draftSource, images };
}

export function getPageDraft(prisma: PrismaClient, actor: Actor, input: DraftInput) {
  return readPageReview(
    prisma,
    actor,
    input.pageId,
    async (tx) => {
      const draft = await requireReadyDraft(tx, await loadDraft(tx, input));
      return { code: draft.code, images: draft.images };
    },
    true,
  );
}

export async function publishPageDraft(
  { prisma, events }: Services,
  actor: Actor,
  input: DraftInput,
) {
  const version = await writePageReview(
    prisma,
    actor,
    input.pageId,
    async (tx, { page }) => {
      const request = await loadDraft(tx, input);
      if (request.status === "published" && request.resultVersion) return request.resultVersion;
      const draft = await requireReadyDraft(tx, request);
      const version = page.currentVersion + 1;
      await tx.pageVersion.create({
        data: {
          ...draft,
          abilities: pageAbilities(draft.source),
          pageId: page.id,
          version,
          title: page.title,
        },
      });
      await tx.page.update({
        where: { id: page.id },
        data: { currentVersion: version, updatedAt: new Date() },
      });
      await tx.pageRevisionRequest.update({
        where: { id: request.id },
        data: { status: "published", resultVersion: version, draftCode: null, draftSource: null },
      });
      await tx.pageComment.updateMany({
        where: { id: { in: pageRevisionCommentIds(request) }, pageId: page.id, resolvedAt: null },
        data: { resolvedAt: new Date() },
      });
      return version;
    },
    true,
  );
  await signalPage(prisma, events, input.pageId);
  return { version };
}
