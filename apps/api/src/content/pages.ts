import { createHash } from "node:crypto";
import type { AdapterContext, ArtifactStore, SecretStore } from "@rakazo/adapter-kit";
import { forgetPageShareSecrets } from "@rakazo/adapters";
import type {
  Actor,
  PageAccessLevel,
  PageDetail,
  PageImageSource,
  PageSummary,
  PageVisibility,
  SharedPage,
} from "@rakazo/contracts";
import {
  knownPageAbilities,
  PAGE_PRIVATE_ERROR_CODE,
  PageAccessLevelSchema,
  PageIconColorSchema,
  pagePrintUrl,
  pageReviewPath,
  pageShareTokenFromSlug,
  pageShareUrl,
  pageWebAppUrl,
} from "@rakazo/contracts";
import {
  ClientError,
  cursorCodec,
  escapeSearchWildcards,
  keysetPage,
  keysetTake,
} from "@rakazo/core";
import { hashToken, mintToken } from "@rakazo/core/node/opaque-token";
import type {
  PageShareSecret,
  Prisma,
  PrismaClient,
  StoredPageImage,
  ThreadEvents,
} from "@rakazo/db";
import {
  activePageAccount,
  cancelPageGrantRequests,
  canViewBotRecord,
  findPageVersionImage,
  IsolationError,
  isOwnerRole,
  isPrivateBot,
  isRecordNotFound,
  lockPage,
  pageGrantWhere,
  pageImageSource,
  pageImageStorageKeys,
  pageOwnerIsActive,
  pageReaderIds,
  pageVersionImages,
  readerPageGrant,
  readPageState,
  runAsSystem,
  setSidebarPin,
  sidebarPinOrder,
  signalPage,
  signalPageUsers,
  signalSidebarChange,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { pageWidget, widgetValues } from "@rakazo/page-kit/compile";
import { z } from "zod";
import {
  connectsToCollections,
  pageCollectionSharing,
  signalPageAccess,
} from "./page-collection-sharing.js";

const PAGE_SHARE_SECRET_KIND = "page_share";
const DEFAULT_LIST_LIMIT = 30;

type PageDeps = {
  prisma: PrismaClient;
  secrets: SecretStore;
  artifacts: ArtifactStore;
  webOrigin: string;
  events?: ThreadEvents;
};

function summarySelect(userId: string) {
  return {
    id: true,
    title: true,
    botId: true,
    groupId: true,
    visibility: true,
    spaceAccess: true,
    currentVersion: true,
    icon: true,
    iconColor: true,
    createdAt: true,
    updatedAt: true,
    chatPinnedAt: true,
    sidebarPins: { where: { userId }, select: { id: true } },
  } satisfies Prisma.PageSelect;
}

type SummaryRow = Prisma.PageGetPayload<{ select: ReturnType<typeof summarySelect> }>;

function pageSummary(row: SummaryRow): PageSummary {
  return {
    id: row.id,
    title: row.title,
    botId: row.botId,
    groupId: row.groupId,
    visibility:
      row.visibility === "link" || row.visibility === "people" ? row.visibility : "private",
    spaceWide: row.spaceAccess !== null,
    currentVersion: row.currentVersion,
    pinned: row.sidebarPins.length > 0,
    chatPinned: Boolean(row.chatPinnedAt),
    icon: row.icon,
    iconColor: PageIconColorSchema.safeParse(row.iconColor).data ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** A page deleted between the ownership read and the write, by another tab, reads as gone. */
async function stillThere<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    if (isRecordNotFound(error)) {
      throw new IsolationError();
    }
    throw error;
  }
}

function findOwnedPage(prisma: PrismaClient, actor: Actor, pageId: string) {
  return prisma.page.findFirst({
    where: { id: pageId, spaceId: actor.spaceId, userId: actor.userId },
    select: {
      ...summarySelect(actor.userId),
      shareSecretId: true,
      memberUserId: true,
    },
  });
}

async function requirePage(prisma: PrismaClient, actor: Actor, pageId: string) {
  const row = await findOwnedPage(prisma, actor, pageId);
  if (!row) throw new IsolationError();
  return row;
}

export class PagePrivateError extends ClientError {
  constructor() {
    super("FORBIDDEN", "This page isn't shared with you", PAGE_PRIVATE_ERROR_CODE);
  }
}

/** Title, icon and color of the actor's own page, without its code. */
export async function getPageSummary(
  prisma: PrismaClient,
  actor: Actor,
  pageId: string,
): Promise<PageSummary> {
  return pageSummary(await requirePage(prisma, actor, pageId));
}

export class PageListCursorError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Invalid page list cursor");
  }
}

/** A cursor in the pinned section carries the pin it stopped at; otherwise the last unpinned page. */
const cursorId = z.string().refine((value) => !value.includes("\u0000"));
const cursorDate = z.string().refine((value) => !Number.isNaN(Date.parse(value)));
const PinCursorSchema = z.object({
  position: z.number().finite(),
  createdAt: cursorDate,
  id: cursorId,
});
const PageListCursorSchema = z.object({
  pin: PinCursorSchema.optional(),
  updatedAt: cursorDate,
  id: cursorId,
});
type PinCursor = z.infer<typeof PinCursorSchema>;

const pageListCursor = cursorCodec(PageListCursorSchema, {
  invalid: () => new PageListCursorError(),
});

/** Pins after the cursor in sidebar order: position, then pin time, then id. */
function afterPin(pin: PinCursor): Prisma.SidebarPinWhereInput[] {
  const createdAt = new Date(pin.createdAt);
  return [
    { position: { gt: pin.position } },
    { position: pin.position, createdAt: { gt: createdAt } },
    { position: pin.position, createdAt, id: { gt: pin.id } },
  ];
}

/** Pinned pages first in sidebar order, then the rest by newest update, then id. */
export async function listPages(
  prisma: PrismaClient,
  actor: Actor,
  input: { botId?: string; groupId?: string; cursor?: string; limit?: number; query?: string },
) {
  const limit = input.limit ?? DEFAULT_LIST_LIMIT;
  const cursor = input.cursor ? pageListCursor.decode(input.cursor) : undefined;
  // Postgres stores no NUL byte in text, so a title filter containing one matches no page.
  if (input.query?.includes("\u0000")) return { items: [], nextCursor: null };
  const select = summarySelect(actor.userId);
  const where: Prisma.PageWhereInput = {
    spaceId: actor.spaceId,
    userId: actor.userId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.botId ? { botId: input.botId, ...(input.groupId ? {} : { groupId: null }) } : {}),
    ...(input.query
      ? { title: { contains: escapeSearchWildcards(input.query), mode: "insensitive" } }
      : {}),
  };
  const rows: Array<{ page: SummaryRow; pin?: PinCursor }> = [];
  if (!cursor || cursor.pin) {
    const pins = await prisma.sidebarPin.findMany({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        page: where,
        ...(cursor?.pin ? { OR: afterPin(cursor.pin) } : {}),
      },
      select: { id: true, position: true, createdAt: true, page: { select } },
      orderBy: sidebarPinOrder,
      take: keysetTake(limit),
    });
    for (const { id, position, createdAt, page } of pins)
      if (page) rows.push({ page, pin: { position, createdAt: createdAt.toISOString(), id } });
  }
  if (rows.length <= limit) {
    const after = cursor && !cursor.pin ? new Date(cursor.updatedAt) : undefined;
    const unpinned = await prisma.page.findMany({
      where: {
        ...where,
        sidebarPins: { none: { userId: actor.userId } },
        // A page unpinned since the pinned read is already listed above.
        ...(rows.length ? { id: { notIn: rows.map((row) => row.page.id) } } : {}),
        ...(cursor && after
          ? { OR: [{ updatedAt: { lt: after } }, { updatedAt: after, id: { lt: cursor.id } }] }
          : {}),
      },
      select,
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: keysetTake(limit - rows.length),
    });
    for (const page of unpinned) rows.push({ page });
  }
  const { items: page, nextCursor } = keysetPage(rows, limit, (last) =>
    pageListCursor.encode({
      ...(last.pin ? { pin: last.pin } : {}),
      updatedAt: last.page.updatedAt.toISOString(),
      id: last.page.id,
    }),
  );
  return {
    items: page.map((row) => pageSummary(row.page)),
    nextCursor,
  };
}

async function shareUrlFor(
  deps: PageDeps,
  row: { id: string; title: string; visibility: string; shareSecretId: string | null },
): Promise<string | null> {
  if (row.visibility === "people") return new URL(pageReviewPath(row.id), deps.webOrigin).href;
  if (row.visibility !== "link" || !row.shareSecretId) return null;
  const secret = await deps.prisma.secret.findUnique({
    where: { id: row.shareSecretId },
    select: { id: true, ciphertext: true },
  });
  if (!secret) return null;
  const token = await deps.secrets.load(secret.ciphertext, { recordId: secret.id });
  return pageShareUrl(deps.webOrigin, row.title, token);
}

// A new tool, arguments or selected live fields need fresh Home Screen consent.
export function storedWidget(source: string) {
  try {
    const widget = pageWidget(source);
    if (!widget) return;
    const binding = widget.live
      ? createHash("sha256")
          .update(JSON.stringify([widget.live, widget.fields.map((field) => field.path)]))
          .digest("hex")
      : "snapshot";
    return { ...widget, binding };
  } catch {
    // Older pages could put arbitrary data under the widget key.
    return;
  }
}

async function pageSharing(
  prisma: PrismaClient,
  actor: Actor,
  page: { memberUserId: string | null; spaceAccess: string | null },
  source: string,
): Promise<NonNullable<PageDetail["sharing"]>> {
  const { spaceId, userId } = actor;
  const [others, lists] = await Promise.all([
    prisma.spaceMember.count({ where: { spaceId, userId: { not: userId } }, take: 1 }),
    pageCollectionSharing(prisma, { spaceId, userId, memberUserId: page.memberUserId }, source),
  ]);
  return {
    spaceAccess: PageAccessLevelSchema.nullable().catch(null).parse(page.spaceAccess),
    hasSpaceMembers: others > 0,
    ...lists,
  };
}

/**
 * Reads another member's page inside the caller's Space when shared with them, or tells a shared
 * chat card that the page is still unshared rather than deleted. Pages outside this Space, in
 * member private chats, or on private or restricted bots stay opaque `NOT_FOUND`.
 */
async function getSharedSpacePage(
  prisma: PrismaClient,
  actor: Actor,
  input: { pageId: string; version?: number },
): Promise<PageDetail> {
  return runAsSystem("read shared page in Space", () =>
    prisma.$transaction(
      async (tx) => {
        const row = await tx.page.findFirst({
          where: { id: input.pageId, spaceId: actor.spaceId },
          select: {
            id: true,
            title: true,
            groupId: true,
            visibility: true,
            spaceAccess: true,
            spaceFirstVersion: true,
            currentVersion: true,
            icon: true,
            iconColor: true,
            createdAt: true,
            updatedAt: true,
            userId: true,
            spaceId: true,
            memberUserId: true,
            bot: {
              select: {
                userId: true,
                access: true,
                conversationMode: true,
                members: { where: { userId: actor.userId }, select: { userId: true } },
              },
            },
            space: {
              select: {
                memberships: {
                  where: { userId: actor.userId, member: { user: activePageAccount } },
                  select: { userId: true, role: true },
                },
              },
            },
            grants: {
              where: pageGrantWhere(actor.userId),
              orderBy: [{ firstVersion: "asc" }, { id: "asc" }],
              take: 1,
              select: { id: true, firstVersion: true, access: true },
            },
          },
        });
        const viewer = row?.space.memberships[0];
        if (!row || !viewer || !(await pageOwnerIsActive(tx, row))) throw new IsolationError();
        const grant = readerPageGrant(row);
        if (row.visibility !== "people" || !grant) {
          const sharedChat =
            row.memberUserId === null &&
            (row.groupId !== null ||
              (row.bot !== null &&
                !isPrivateBot(row.bot) &&
                canViewBotRecord(row.bot, actor.userId, isOwnerRole(viewer.role))));
          if (sharedChat) throw new PagePrivateError();
          throw new IsolationError();
        }
        const version = input.version ?? row.currentVersion;
        if (version < grant.firstVersion) throw new IsolationError();
        const latest = version === row.currentVersion;
        const [stored, owner, readerState] = await Promise.all([
          tx.pageVersion.findUnique({
            where: { pageId_version: { pageId: row.id, version } },
            select: { id: true, title: true, code: true, images: true, abilities: true },
          }),
          tx.user.findUnique({
            where: { id: row.userId },
            select: { name: true, image: true },
          }),
          latest ? readPageState(tx, row.id, actor.userId) : undefined,
        ]);
        if (!stored) throw new IsolationError();
        return {
          ...pageSummary({
            ...row,
            title: latest ? row.title : stored.title,
            botId: null,
            groupId: null,
            chatPinnedAt: null,
            sidebarPins: [],
          }),
          isOwner: false,
          viewerSpaceId: actor.spaceId,
          version,
          code: stored.code,
          images: pageVersionImages(stored),
          abilities: knownPageAbilities(stored.abilities),
          owner: { name: owner?.name ?? "", image: owner?.image ?? null },
          shareUrl: null,
          ...(readerState ? { readerState } : {}),
        };
      },
      { isolationLevel: "RepeatableRead" },
    ),
  );
}

export async function getPage(
  deps: PageDeps,
  actor: Actor,
  input: { pageId: string; version?: number; link?: boolean },
): Promise<PageDetail> {
  const row = input.link
    ? await requirePage(deps.prisma, actor, input.pageId)
    : await findOwnedPage(deps.prisma, actor, input.pageId);
  if (!row) return getSharedSpacePage(deps.prisma, actor, input);
  const version = input.version ?? row.currentVersion;
  const latest = version === row.currentVersion;
  const [stored, owner, readerState] = await Promise.all([
    deps.prisma.pageVersion.findUnique({
      where: { pageId_version: { pageId: row.id, version } },
      select: { id: true, source: true, code: true, images: true, abilities: true },
    }),
    deps.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { name: true, image: true },
    }),
    latest
      ? runAsSystem("read the owner's saved page values", () =>
          readPageState(deps.prisma, row.id, actor.userId),
        )
      : undefined,
  ]);
  if (!stored) throw new IsolationError();
  const widget = latest && row.visibility === "private" ? storedWidget(stored.source) : undefined;
  return {
    ...pageSummary(row),
    ...(widget && {
      widget: {
        layout: widget.layout,
        binding: widget.binding,
        items: widgetValues(widget, widget.snapshot),
      },
    }),
    viewerSpaceId: actor.spaceId,
    version,
    code: stored.code,
    images: pageVersionImages(stored),
    abilities: knownPageAbilities(stored.abilities),
    owner: { name: owner?.name ?? "", image: owner?.image ?? null },
    // Cards skip the secret store; a token it cannot read hides only the link.
    shareUrl: input.link
      ? await shareUrlFor(deps, row).catch((error: unknown) => {
          getLogger().error("page link token load", error);
          return null;
        })
      : null,
    ...(input.link
      ? {
          printUrl: new URL(pagePrintUrl(row.id, actor.spaceId), deps.webOrigin).href,
          appUrl: new URL(pageWebAppUrl(row.id, actor.spaceId), deps.webOrigin).href,
          sharing: await pageSharing(deps.prisma, actor, row, stored.source),
        }
      : {}),
    ...(readerState ? { readerState } : {}),
  };
}

export async function renamePage(
  prisma: PrismaClient,
  actor: Actor,
  pageId: string,
  title: string,
  events?: ThreadEvents,
) {
  await requirePage(prisma, actor, pageId);
  const renamed = pageSummary(
    await stillThere(
      prisma.page.update({
        where: { id: pageId },
        data: { title, updatedAt: new Date() },
        select: summarySelect(actor.userId),
      }),
    ),
  );
  if (events) await signalPage(prisma, events, pageId);
  return renamed;
}

export function listChatPagePins(
  prisma: PrismaClient,
  actor: Actor,
  { botId, groupId }: { botId?: string; groupId?: string },
) {
  if (!botId && !groupId) return [];
  return prisma.page.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      ...(groupId ? { groupId } : { botId, groupId: null }),
      chatPinnedAt: { not: null },
    },
    select: { id: true, title: true },
    orderBy: [{ chatPinnedAt: "desc" }, { id: "asc" }],
  });
}

export async function pinPage(
  prisma: PrismaClient,
  actor: Actor,
  pageId: string,
  pinned: boolean,
  events?: ThreadEvents,
  destination: "chat" | "sidebar" = "sidebar",
) {
  const owned = await requirePage(prisma, actor, pageId);
  if (destination === "chat") {
    if (!owned.botId && !owned.groupId && pinned)
      throw new ClientError("BAD_REQUEST", "This page has no chat");
    if (Boolean(owned.chatPinnedAt) === pinned) return pageSummary(owned);
    const page = await stillThere(
      prisma.page.update({
        where: { id: pageId, userId: actor.userId, spaceId: actor.spaceId },
        data: { chatPinnedAt: pinned ? new Date() : null },
        select: summarySelect(actor.userId),
      }),
    );
    if (events) await signalPageUsers(events, [actor.userId]);
    return pageSummary(page);
  }
  const { page, changed } = await stillThere(
    prisma.$transaction(async (tx) => {
      const changed = await setSidebarPin(tx, actor, { pageId }, pinned);
      const page = await tx.page.findUniqueOrThrow({
        where: { id: pageId, userId: actor.userId, spaceId: actor.spaceId },
        select: summarySelect(actor.userId),
      });
      return { page, changed };
    }),
  );
  if (changed) await signalSidebarChange(events, actor, true);
  return pageSummary(page);
}

export class PageShareConflictError extends ClientError {
  constructor() {
    super("CONFLICT", "The page's sharing changed at the same time; try again");
  }
}

class PageListsLinkError extends ClientError {
  constructor() {
    super(
      "CONFLICT",
      "This page shows your lists, so it can't be open to anyone with the link. Share it with people instead.",
      "PAGE_LISTS_LINK",
    );
  }
}

/**
 * Compare-and-swap on the link, so concurrent changes never both win or orphan a sealed token.
 * Turning on a page that already has a link keeps that link (`kept`), so two turn-ons at once
 * both hand out the one URL that works, unless that link is `next.unreadable`: its token can't
 * be loaded, so it is replaced. `replaced` is the secret a swap deleted, for the caller to remove
 * from the secret store once committed.
 */
async function swapPageShare(
  prisma: PrismaClient,
  pageId: string,
  next: {
    tokenHash: string;
    secret: { id: string; data: Prisma.SecretUncheckedCreateInput };
    unreadable: string | null;
  } | null,
  scope: { spaceId: string; userId: string },
  visibility: PageVisibility,
  spaceAccess: PageAccessLevel | null = null,
): Promise<{ kept: boolean; replaced: PageShareSecret | null; revoked: (string | null)[] }> {
  for (let attempt = 0; ; attempt++) {
    const outcome = await runAsSystem("change sharing on an owned page", () =>
      prisma.$transaction(async (tx) => {
        const current = await tx.page.findUnique({
          where: { id: pageId, spaceId: scope.spaceId, userId: scope.userId },
          select: {
            shareSecretId: true,
            visibility: true,
            currentVersion: true,
            spaceAccess: true,
            spaceFirstVersion: true,
          },
        });
        if (!current) throw new IsolationError();
        if (next) {
          const version = await tx.pageVersion.findUnique({
            where: { pageId_version: { pageId, version: current.currentVersion } },
            select: { source: true },
          });
          if (version && connectsToCollections(version.source)) throw new PageListsLinkError();
        }
        if (next && current.shareSecretId && current.shareSecretId !== next.unreadable) {
          return { kept: true, replaced: null, revoked: [] };
        }
        if (next) await tx.secret.create({ data: next.secret.data });
        const moved = await tx.page.updateMany({
          where: {
            id: pageId,
            shareSecretId: current.shareSecretId,
            visibility: current.visibility,
            // A save may have connected a list since the check above.
            ...(next ? { currentVersion: current.currentVersion } : {}),
          },
          data: {
            spaceAccess,
            spaceFirstVersion: spaceAccess
              ? (current.spaceFirstVersion ?? current.currentVersion)
              : null,
            ...(next
              ? {
                  visibility: "link",
                  shareTokenHash: next.tokenHash,
                  shareSecretId: next.secret.id,
                }
              : { visibility, shareTokenHash: null, shareSecretId: null }),
          },
        });
        // Rolling back drops the new secret with the failed swap.
        if (moved.count === 0) throw new PageShareConflictError();
        const revoked =
          current.visibility === "people" && visibility !== "people"
            ? await tx.pageGrant.findMany({ where: { pageId }, select: { id: true, userId: true } })
            : [];
        if (revoked.length) {
          await cancelPageGrantRequests(
            tx,
            revoked.map(({ id }) => id),
          );
          await tx.pageGrant.deleteMany({ where: { pageId } });
        }
        const userIds = revoked.map(({ userId }) => userId);
        // Members see the page appear, change or go as it is shared with the Space.
        if (spaceAccess !== current.spaceAccess) {
          const members = await tx.spaceMember.findMany({
            where: { spaceId: scope.spaceId },
            select: { userId: true },
          });
          userIds.push(...members.map(({ userId }) => userId));
        }
        if (!current.shareSecretId) return { kept: false, replaced: null, revoked: userIds };
        const replaced = await tx.secret.findUnique({
          where: { id: current.shareSecretId },
          select: { id: true, ciphertext: true },
        });
        await tx.secret.deleteMany({ where: { id: current.shareSecretId } });
        return { kept: false, replaced, revoked: userIds };
      }),
    ).catch((error: unknown) => {
      if (error instanceof PageShareConflictError && attempt === 0) return null;
      throw error;
    });
    if (outcome) return outcome;
  }
}

/**
 * A fresh token when the page has no live link, so a link shared before it was turned off stays
 * dead. Turning on a page that already has a link returns that link, or replaces it when its
 * token can't be read, so the owner always gets a link they can copy.
 */
export async function setPageVisibility(
  deps: PageDeps,
  actor: Actor,
  input: { pageId: string; visibility: PageVisibility; spaceAccess?: PageAccessLevel },
  signal: AbortSignal,
): Promise<{ visibility: PageVisibility; shareUrl: string | null }> {
  const row = await requirePage(deps.prisma, actor, input.pageId);
  if (input.visibility !== "link") {
    const { replaced, revoked } = await swapPageShare(
      deps.prisma,
      row.id,
      null,
      actor,
      input.visibility,
      input.visibility === "people" ? (input.spaceAccess ?? null) : null,
    );
    if (replaced) await forgetPageShareSecrets(deps.secrets, [replaced]);
    if (deps.events) {
      await signalPageUsers(deps.events, [actor.userId, ...revoked]);
      await signalPageAccess(deps.events, actor.spaceId);
    }
    return {
      visibility: input.visibility,
      shareUrl:
        input.visibility === "people" ? new URL(pageReviewPath(row.id), deps.webOrigin).href : null,
    };
  }
  let unreadable: string | null = null;
  const existing =
    row.visibility === "link"
      ? await shareUrlFor(deps, row).catch((error: unknown) => {
          getLogger().error("page link token load", error);
          unreadable = row.shareSecretId;
          return null;
        })
      : null;
  if (existing) return { visibility: "link", shareUrl: existing };
  const token = mintToken();
  const stored = await deps.secrets.put(token, {
    operationId: `page-share:${row.id}`,
    traceId: `page-share:${row.id}`,
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal,
  });
  let swapped: Awaited<ReturnType<typeof swapPageShare>>;
  try {
    swapped = await swapPageShare(
      deps.prisma,
      row.id,
      {
        tokenHash: hashToken(token),
        secret: {
          id: stored.id,
          data: {
            id: stored.id,
            userId: actor.userId,
            spaceId: actor.spaceId,
            kind: PAGE_SHARE_SECRET_KIND,
            ciphertext: stored.ciphertext,
          },
        },
        unreadable,
      },
      actor,
      "link",
    );
  } catch (error) {
    await forgetPageShareSecrets(deps.secrets, [stored]);
    throw error;
  }
  if (swapped.kept) {
    // Another turn-on won while this one sealed its token: both callers get the winner's link.
    await forgetPageShareSecrets(deps.secrets, [stored]);
    const latest = await requirePage(deps.prisma, actor, row.id);
    const winner = latest.visibility === "link" ? await shareUrlFor(deps, latest) : null;
    if (winner) return { visibility: "link", shareUrl: winner };
    throw new PageShareConflictError();
  }
  if (swapped.replaced) await forgetPageShareSecrets(deps.secrets, [swapped.replaced]);
  if (deps.events) await signalPageUsers(deps.events, [actor.userId, ...swapped.revoked]);
  return { visibility: "link", shareUrl: pageShareUrl(deps.webOrigin, row.title, token) };
}

export async function removePage(deps: PageDeps, actor: Actor, pageId: string) {
  const row = await requirePage(deps.prisma, actor, pageId);
  const { removed, reviewers, imageKeys } = await runAsSystem(
    "remove an owned page and notify its reviewers",
    () =>
      deps.prisma.$transaction(async (tx) => {
        if (deps.events) await lockPage(tx, pageId);
        const reviewers = deps.events ? await pageReaderIds(tx, pageId) : [];
        const imageKeys = await pageImageStorageKeys(tx, { id: row.id });
        // The deleted row's link, not the one read before: a share may have swapped it since.
        const deleted = await stillThere(
          tx.page.delete({
            where: { id: row.id, userId: actor.userId, spaceId: actor.spaceId },
            select: { shareSecretId: true },
          }),
        );
        if (!deleted.shareSecretId) return { removed: null, reviewers, imageKeys };
        const secret = await tx.secret.findUnique({
          where: { id: deleted.shareSecretId },
          select: { id: true, ciphertext: true },
        });
        await tx.secret.deleteMany({ where: { id: deleted.shareSecretId } });
        return { removed: secret, reviewers, imageKeys };
      }),
  );
  await removePageImageFiles(deps.artifacts, actor, imageKeys);
  if (deps.events) await signalPageUsers(deps.events, [actor.userId, ...reviewers]);
  if (removed) await forgetPageShareSecrets(deps.secrets, [removed]);
  return { ok: true as const };
}

/** The current version of a page shared by link, or null for any token that does not open one. */
async function sharedPageVersion(prisma: PrismaClient, token: string) {
  if (pageShareTokenFromSlug(token) !== token) return null;
  const page = await runAsSystem("page share link", () =>
    prisma.page.findUnique({
      where: { shareTokenHash: hashToken(token) },
      select: {
        visibility: true,
        title: true,
        currentVersion: true,
        updatedAt: true,
        id: true,
        userId: true,
        spaceId: true,
        shareSecretId: true,
      },
    }),
  );
  // A link lives only while its sealed token does, whatever removed the token.
  if (page?.visibility !== "link" || !page.shareSecretId) return null;
  if (!(await runAsSystem("page share link", () => pageOwnerIsActive(prisma, page)))) return null;
  const version = await runAsSystem("page share link", () =>
    prisma.pageVersion.findUnique({
      where: { pageId_version: { pageId: page.id, version: page.currentVersion } },
      select: { id: true, pageId: true, code: true, images: true },
    }),
  );
  return version ? { page, version } : null;
}

export async function readSharedPage(
  prisma: PrismaClient,
  token: string,
): Promise<SharedPage | null> {
  const shared = await sharedPageVersion(prisma, token);
  if (!shared) return null;
  const { page, version } = shared;
  return {
    title: page.title,
    code: version.code,
    images: pageVersionImages(version),
    version: page.currentVersion,
    updatedAt: page.updatedAt.toISOString(),
  };
}

export async function readSharedPageImage(
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  token: string,
  imageId: string,
): Promise<PageImageSource | null> {
  const shared = await sharedPageVersion(deps.prisma, token);
  if (!shared) return null;
  const image = await runAsSystem("page share link image", () =>
    findPageVersionImage(deps.prisma, shared.version, imageId),
  );
  return image && readPageImage(deps.artifacts, shared.page, image);
}

function pageImageContext(
  owner: Pick<Actor, "spaceId" | "userId">,
  operationId: string,
): AdapterContext {
  const { spaceId, userId } = owner;
  return {
    operationId,
    traceId: operationId,
    spaceId,
    userId,
    signal: new AbortController().signal,
  };
}

/** A stored page picture as the viewer embeds it, read from the page's own Space. */
export async function readPageImage(
  artifacts: ArtifactStore,
  reader: { userId: string },
  image: StoredPageImage,
): Promise<PageImageSource> {
  const context = pageImageContext(
    { spaceId: image.spaceId, userId: reader.userId },
    "page-image-read",
  );
  return pageImageSource(image, await artifacts.get(image.storageKey, context));
}

/** Removes deleted pages' pictures once the deletion commits; the rows are gone, so failures only log. */
async function removePageImageFiles(
  artifacts: ArtifactStore,
  actor: Pick<Actor, "spaceId" | "userId">,
  storageKeys: string[],
) {
  const context = pageImageContext(actor, "page-image-delete");
  for (const result of await Promise.allSettled(
    storageKeys.map((storageKey) => artifacts.remove(storageKey, context)),
  ))
    if (result.status === "rejected") getLogger().error("page picture cleanup", result.reason);
}
