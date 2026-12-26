import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import {
  Id,
  IsoDate,
  PAGE_ICON_COLORS,
  PAGE_IMAGE_PREFIX,
  PAGE_IMAGES_MAX,
  PAGE_LIST_MAX_LIMIT,
  PAGE_TITLE_MAX_LENGTH,
  PageIconColorSchema,
  PageTitleSchema,
  PageVersionNumber,
} from "@rakazo/contracts";
import {
  CARD_TITLE_ESCAPED_CHARACTERS,
  containsSecret,
  escapeSearchWildcards,
  redactSecrets,
  restoredPageTitle,
  textEditsGiven,
  watchToolRefusal,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  isUniqueViolation,
  pageImageNames,
  pageImagesNamedIn,
  pageVersionImages,
  readPageState,
  runAsSystem,
  signalPage,
  signalPageUsers,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import {
  pageCollectionBindings,
  pageLiveBindings,
  replaceSourceData,
} from "@rakazo/page-kit/compile";
import { isPageIcon } from "@rakazo/page-kit/icon-names";
import { checkPageSource, PAGE_KIT_GUIDE, PAGE_LISTS_GUIDE } from "@rakazo/page-kit/validate";
import { z } from "zod";
import { MAX_APPROVAL_DETAIL_LENGTH } from "../../approvals/approval-ask.js";
import { argumentGiven } from "../../bots/update-bot-patch.js";
import { declaredRead } from "../../routines/routine-watch.js";
import { TOOL_RESULT_TEXT_LIMIT } from "../../runtime/pi/pi-runtime-limits.js";
import { editText } from "../../tools/text-edits.js";
import type { RunContext } from "../assembly/run-context.js";
import {
  chatResourceScope,
  conversationGroupId,
  neverAsks,
  recordOutsideText,
} from "../assembly/run-context.js";
import { publishMessage } from "../assembly/run-messages.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import type { ToolRequest } from "./run-tool-request.js";
import type { PageImageSources } from "./run-tools-page-images.js";
import {
  keptPageImageNames,
  pageImageSourceLabels,
  parsePageImageSources,
  preparePageImages,
  stagePageImages,
  storePageImages,
} from "./run-tools-page-images.js";
import { listAccessLines, pageListProblem } from "./run-tools-page-lists.js";

/**
 * A bot reaches its own pages and its group's pages, from any of its chats or routines; another
 * bot's page answers as if it did not exist, since its source may hold that chat's text. A page
 * made in a member's private chat is reached only from that private chat, for the same reason.
 */
function reachablePages(ctx: RunContext) {
  const { run, bot } = ctx;
  return chatResourceScope({
    spaceId: run.spaceId,
    userId: run.userId,
    botId: bot.id,
    groupId: conversationGroupId(ctx),
    memberUserId: ctx.privateMemberUserId,
  });
}

function reachablePage(ctx: RunContext, pageId: string) {
  return { id: pageId, ...reachablePages(ctx) };
}

/** How many earlier versions a page read names; any saved version can be read by its number. */
const RECENT_VERSIONS = 20;

async function savedVersion(ctx: RunContext, pageId: string, value: unknown) {
  const version = PageVersionNumber.safeParse(value);
  if (!version.success) return null;
  return ctx.deps.prisma.pageVersion.findFirst({
    where: { version: version.data, page: reachablePage(ctx, pageId) },
    select: { id: true, version: true, title: true, source: true, images: true, createdAt: true },
  });
}

const noSavedVersion = {
  error: "That page has no saved version with that number.",
  unchanged: true,
};

const PageListCursor = z.object({ pageId: Id, updatedAt: IsoDate });

async function listPages(ctx: RunContext, args: Record<string, unknown>) {
  const query =
    typeof args.query === "string" ? args.query.trim().slice(0, PAGE_TITLE_MAX_LENGTH) : "";
  let afterCursor: Prisma.PageWhereInput | undefined;
  if (argumentGiven(args.cursor)) {
    const cursor = PageListCursor.safeParse(args.cursor);
    if (!cursor.success) return { error: "Pass nextCursor from the previous page list." };
    const updatedAt = new Date(cursor.data.updatedAt);
    afterCursor = {
      OR: [{ updatedAt: { lt: updatedAt } }, { updatedAt, id: { lt: cursor.data.pageId } }],
    };
  }
  const reachable = reachablePages(ctx);
  const rows = await ctx.deps.prisma.page.findMany({
    where: {
      ...reachable,
      ...(query ? { title: { contains: escapeSearchWildcards(query), mode: "insensitive" } } : {}),
      AND: [...reachable.AND, ...(afterCursor ? [afterCursor] : [])],
    },
    select: { id: true, title: true, visibility: true, updatedAt: true },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: PAGE_LIST_MAX_LIMIT + 1,
  });
  const pages = [];
  let serializedPagesLength = 0;
  for (const row of rows.slice(0, PAGE_LIST_MAX_LIMIT)) {
    const pageId = row.id;
    const updatedAt = row.updatedAt.toISOString();
    const page = { pageId, title: row.title, updatedAt, ...pageSharingHint(row.visibility) };
    const length = serializedPagesLength + JSON.stringify(page).length + Number(pages.length > 0);
    // Reserve space for continuation, including when the result budget is what ends this batch.
    const envelopeLength = JSON.stringify({ pages: [], nextCursor: { pageId, updatedAt } }).length;
    if (length + envelopeLength > TOOL_RESULT_TEXT_LIMIT) break;
    pages.push(page);
    serializedPagesLength = length;
  }
  const last = pages.at(-1);
  if (pages.length)
    recordOutsideText(
      ctx,
      pages.map((page) => page.title),
    );
  return {
    ...(rows.length > pages.length && last
      ? { nextCursor: { pageId: last.pageId, updatedAt: last.updatedAt } }
      : {}),
    pages,
  };
}

function editsGiven(args: Record<string, unknown>): boolean {
  return textEditsGiven(args.edits);
}

function mapGiven(value: unknown): boolean {
  if (typeof value === "object" && value !== null) return Object.keys(value).length > 0;
  return argumentGiven(value);
}

/** How many of source, edits and data were sent; a save takes at most one. */
function sourceChanges(args: Record<string, unknown>): number {
  return [argumentGiven(args.source), editsGiven(args), mapGiven(args.data)].filter(Boolean).length;
}

/** The page a save would store: the given source, or the current one with the edits or data applied. */
function proposedSource(
  ctx: RunContext,
  current: string,
  args: Record<string, unknown>,
): { ok: true; source: string } | { ok: false; error: string } {
  if (mapGiven(args.data)) {
    try {
      // The run's own time, so a repeated refresh is the same request to the approval checks.
      const asOf = ctx.run.createdAt.toISOString();
      const data = args.data as Record<string, unknown>;
      return { ok: true, source: replaceSourceData(current, data, asOf) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (!editsGiven(args))
    return { ok: true, source: argumentGiven(args.source) ? String(args.source) : current };
  const edited = editText(current, args.edits, "edits", "the page");
  return edited.ok ? { ok: true, source: edited.text } : edited;
}

/** Text kept on each side of a change inside a line, so the card shows where it is. */
const CHANGE_CONTEXT = 40;

/**
 * What changes, without what both versions share: whole lines at the start and end, then
 * characters inside the changed lines, keeping a little context around the change.
 */
function changedLines(before: string, after: string): string[] {
  const old = before.split("\n");
  const next = after.split("\n");
  let start = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start++;
  let end = 0;
  while (
    end < old.length - start &&
    end < next.length - start &&
    old[old.length - 1 - end] === next[next.length - 1 - end]
  )
    end++;
  const removed = old.slice(start, old.length - end).join("\n");
  const added = next.slice(start, next.length - end).join("\n");
  let head = 0;
  while (head < removed.length && head < added.length && removed[head] === added[head]) head++;
  let tail = 0;
  while (
    tail < removed.length - head &&
    tail < added.length - head &&
    removed[removed.length - 1 - tail] === added[added.length - 1 - tail]
  )
    tail++;
  const cut = Math.max(0, head - CHANGE_CONTEXT);
  const keep = Math.max(0, tail - CHANGE_CONTEXT);
  const shorten = (text: string) =>
    `${cut ? "…" : ""}${text.slice(cut, text.length - keep)}${keep ? "…" : ""}`;
  const block = (lineCount: number, text: string, sign: string) =>
    lineCount
      ? shorten(text)
          .split("\n")
          .map((line) => `${sign} ${line}`)
      : [];
  return [
    ...block(old.length - end - start, removed, "-"),
    ...block(next.length - end - start, added, "+"),
  ];
}

/**
 * Anyone with a shared page's link sees each save at once, so a save to one is held for approval,
 * except under Never ask. The card shows every line that changes, and the approval holds the
 * version it was shown against. A save that would fail anyway is not held: it fails as it would.
 * An approved replay stays held so it claims the approval it was given.
 */
export async function holdSharedPageSave(
  ctx: RunContext,
  request: ToolRequest,
): Promise<{ error: string } | undefined> {
  if (request.nextApprovedTool === "save_page") {
    request.heldForApproval = true;
    return undefined;
  }
  // Only a card the user approved pins a version.
  const { approvedVersion: _version, approvedVisibility: _visibility, ...args } = request.args;
  request.args = args;
  request.effectRequest = args;
  if (args.help === true || args.list === true || !argumentGiven(args.pageId)) return undefined;
  const hasTitle = argumentGiven(args.title);
  const changes = sourceChanges(args);
  const hasChange = changes > 0 || hasTitle || mapGiven(args.images);
  const restoring = argumentGiven(args.restore);
  // A save that mixes them, or gives more than one of source, edits and data, fails as it is.
  if (changes > 1 || (restoring ? hasChange : !hasChange)) return undefined;
  if (await neverAsks(ctx)) return undefined;
  const page = await ctx.deps.prisma.page.findFirst({
    where: reachablePage(ctx, String(args.pageId)),
    select: {
      title: true,
      visibility: true,
      currentVersion: true,
      versions: {
        orderBy: { version: "desc" },
        take: 1,
        select: { id: true, title: true, source: true, images: true },
      },
    },
  });
  if (!page || !["link", "people"].includes(page.visibility)) return undefined;
  const parsedTitle = hasTitle ? PageTitleSchema.safeParse(args.title) : undefined;
  if (parsedTitle && !parsedTitle.success) return undefined;
  const current = page.versions[0]?.source ?? "";
  const restored = restoring
    ? await savedVersion(ctx, String(args.pageId), args.restore)
    : undefined;
  if (restored === null) return undefined;
  const proposed = proposedSource(ctx, restored?.source ?? current, args);
  if (!proposed.ok) return undefined;
  const check = checkPageSource(proposed.source);
  const sources = mapGiven(args.images) ? parsePageImageSources(args.images) : {};
  if (typeof sources === "string") return undefined;
  if (
    !check.ok ||
    containsSecret([proposed.source, check.code, args.data, ...Object.values(sources)], ctx.secrets)
  )
    return undefined;
  const newTitle =
    restored && page.versions[0]
      ? restoredPageTitle(page.title, page.versions[0].title, restored.title)
      : parsedTitle?.data;
  // A restore can add, drop or swap a picture while the source stays the same.
  const shownImages = restored && page.versions[0] ? pageVersionImages(page.versions[0]) : {};
  const restoredImages = restored ? pageVersionImages(restored) : {};
  const changedPictures = Object.keys({ ...shownImages, ...restoredImages }).filter(
    (name) => shownImages[name] !== restoredImages[name],
  );
  const lines = [
    ...(restored ? [`Restore version ${restored.version}`] : []),
    // The title as it would be stored.
    ...(newTitle !== undefined
      ? [`Title: ${redactSecrets(newTitle, ctx.secrets).slice(0, PAGE_TITLE_MAX_LENGTH)}`]
      : []),
    ...(typeof args.pin === "boolean"
      ? [args.pin ? "Sidebar: pin page" : "Sidebar: unpin page"]
      : []),
    ...(await listAccessLines(ctx, current, proposed.source)),
    ...changedLines(current, proposed.source),
    ...changedPictures.map((name) => `Image ${name}: as in that version`),
    ...Object.entries(
      await pageImageSourceLabels(ctx, pageImagesNamedIn(sources, proposed.source)),
    ).map(([name, source]) => `+ Image ${name}: ${source.replace(/[\p{Cc}\u2028\u2029]+/gu, " ")}`),
  ];
  // Measured as the card shows it, redacted, so nothing an approval covers is cut off.
  if (redactSecrets(lines.join("\n"), ctx.secrets).length > MAX_APPROVAL_DETAIL_LENGTH)
    return {
      error: restored
        ? "This page is shared, and this restore is too long to show the user for approval. Ask them to restore it from Version history on the page."
        : "This page is shared, and this change is too long to show the user for approval. Save it as several smaller edits, not source or data.",
    };
  const title = page.title.replace(new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g"), "\\$&");
  // Stored approvals do not keep key order, so a refresh is approved as the text its card showed.
  const { data, ...others } = args;
  request.args = {
    ...(mapGiven(data) ? { ...others, source: proposed.source } : args),
    approvedVersion: page.currentVersion,
    approvedVisibility: page.visibility,
  };
  request.effectRequest = request.args;
  request.heldForApproval = true;
  request.fleetSummary = { title: `Update shared page “${title}”?`, lines };
  return undefined;
}

function pageSharingHint(visibility: string | undefined) {
  if (visibility === "link") return { sharedByLink: true };
  if (visibility === "people") return { sharedWithPeople: true };
  return {};
}

/**
 * The first tool a page reads live that its author's connectors declare as able to change data.
 * A tool they do not offer passes here; the read refuses it again for each viewer.
 */
async function liveWriteTool(ctx: RunContext, source: string): Promise<string | undefined> {
  const { connector } = ctx.deps;
  const bindings = Object.values(pageLiveBindings(source));
  if (!connector || !bindings.length) return undefined;
  let tools: ConnectorTool[];
  try {
    tools = await connector.discoverTools(ctx.context);
  } catch {
    return undefined;
  }
  for (const { tool } of bindings) {
    const found = tools.find((candidate) => candidate.name === tool);
    if (found && watchToolRefusal({ toolName: tool, readOnly: declaredRead(found), rules: [] })) {
      return tool;
    }
  }
  return undefined;
}

async function savePage(ctx: RunContext, call: ToolCall) {
  const { deps, run, bot } = ctx;
  const { args } = call;
  if (args.help === true)
    return {
      guide: `${PAGE_KIT_GUIDE}\n${PAGE_LISTS_GUIDE}`,
    };
  if (args.list === true) return listPages(ctx, args);
  const pageId = argumentGiven(args.pageId) ? String(args.pageId) : undefined;
  const hasSource = argumentGiven(args.source);
  const restore = argumentGiven(args.restore) ? args.restore : undefined;
  const changes = sourceChanges(args);
  const hasImages = mapGiven(args.images);
  if (restore !== undefined && (!pageId || changes || hasImages || argumentGiven(args.title)))
    return { error: "restore takes only a pageId, pin and icon." };
  if (changes > 1) return { error: "Send only one of source, edits or data." };
  const sources: PageImageSources | string = hasImages ? parsePageImageSources(args.images) : {};
  if (typeof sources === "string") return { error: sources, unchanged: true };
  let title: string | undefined;
  if (argumentGiven(args.title)) {
    const parsed = PageTitleSchema.safeParse(args.title);
    if (!parsed.success) return { error: "title must be 1 to 200 characters." };
    title = redactSecrets(parsed.data, ctx.secrets).slice(0, PAGE_TITLE_MAX_LENGTH);
  }
  const appIcon = parseAppIcon(args);
  if (typeof appIcon === "string") return { error: appIcon, unchanged: true };
  const pin = typeof args.pin === "boolean" ? args.pin : undefined;

  const page = pageId
    ? await deps.prisma.page.findFirst({
        where: reachablePage(ctx, pageId),
        select: {
          id: true,
          title: true,
          visibility: true,
          currentVersion: true,
          versions: {
            orderBy: { version: "desc" },
            take: 1,
            select: { id: true, title: true, source: true, images: true },
          },
        },
      })
    : null;
  if (pageId && !page) return { error: "No page with that pageId belongs to this bot or chat." };
  const currentVersion = page?.versions[0];
  const current = currentVersion?.source ?? "";
  const restored =
    page && restore !== undefined ? await savedVersion(ctx, page.id, restore) : undefined;
  if (restored === null) return noSavedVersion;
  if (page && currentVersion && restored) {
    recordOutsideText(ctx, restored.title);
    title = redactSecrets(
      restoredPageTitle(page.title, currentVersion.title, restored.title),
      ctx.secrets,
    ).slice(0, PAGE_TITLE_MAX_LENGTH);
  }
  // A restore keeps the chosen version's pictures, which later versions may have dropped.
  const imagesFrom = restored ?? currentVersion;
  const previousImages = imagesFrom ? pageVersionImages(imagesFrom, "reject") : {};

  if (
    page &&
    !changes &&
    !title &&
    !hasImages &&
    (Object.keys(appIcon).length > 0 || pin !== undefined)
  ) {
    await deps.prisma.$transaction(async (tx) => {
      await tx.page.update({
        where: { id: page.id },
        data: appIcon,
      });
      if (pin === true) {
        const existingPin = await tx.sidebarPin.findUnique({
          where: { userId_pageId: { userId: run.userId, pageId: page.id } },
          select: { id: true },
        });
        if (!existingPin) {
          const last = await tx.sidebarPin.findFirst({
            where: { spaceId: run.spaceId, userId: run.userId },
            orderBy: { position: "desc" },
            select: { position: true },
          });
          await tx.sidebarPin.create({
            data: {
              spaceId: run.spaceId,
              userId: run.userId,
              pageId: page.id,
              position: (last?.position ?? 0) + 1024,
            },
          });
        }
      } else if (pin === false) {
        await tx.sidebarPin.deleteMany({
          where: { spaceId: run.spaceId, userId: run.userId, pageId: page.id },
        });
      }
    });
    if (deps.events?.publishSpaceChange) {
      await bestEffort("signal page update", signalPage(deps.prisma, deps.events, page.id));
      if (pin !== undefined) {
        await bestEffort(
          "signal sidebar pins",
          deps.events.publishSpaceChange(run.spaceId, "pins"),
        );
      }
    }
    return { pageId: page.id, ...appIcon, ...(pin === undefined ? {} : { pinned: pin }) };
  }
  if (page && !changes && !title && !hasImages) {
    if (argumentGiven(args.version)) {
      const saved = await savedVersion(ctx, page.id, args.version);
      if (!saved) return noSavedVersion;
      recordOutsideText(ctx, [saved.title, saved.source]);
      return {
        pageId: page.id,
        version: saved.version,
        title: saved.title,
        source: saved.source,
      };
    }
    const versions = await deps.prisma.pageVersion.findMany({
      where: { pageId: page.id, version: { lt: page.currentVersion } },
      orderBy: { version: "desc" },
      take: RECENT_VERSIONS,
      select: { version: true, title: true, createdAt: true },
    });
    if (versions.length)
      recordOutsideText(
        ctx,
        versions.map((version) => version.title),
      );
    const readerState = await runAsSystem("read the user's saved page values", () =>
      readPageState(deps.prisma, page.id, ctx.run.userId),
    );
    recordOutsideText(ctx, current);
    if (Object.keys(readerState).length) recordOutsideText(ctx, readerState);
    return {
      pageId: page.id,
      version: page.currentVersion,
      title: page.title,
      ...pageSharingHint(page.visibility),
      source: current,
      ...(Object.keys(readerState).length ? { readerState } : {}),
      ...(Object.keys(previousImages).length ? { images: Object.keys(previousImages) } : {}),
      ...(versions.length
        ? {
            earlierVersions: versions.map(({ version, title, createdAt }) => ({
              version,
              title,
              savedAt: createdAt.toISOString(),
            })),
          }
        : {}),
    };
  }
  if (!page && changes && !hasSource)
    return { error: "edits and data need the pageId of the page to change." };
  if (!page && !hasSource) return { error: "A new page needs source." };
  if (!page && !title) return { error: "A new page needs a title." };

  // An approved change applies only to the version the user saw it against.
  if (page && args.approvedVersion !== undefined && args.approvedVersion !== page.currentVersion)
    return { error: "The page changed while saving; read it again and retry.", unchanged: true };
  // Older approval cards were only issued for link sharing.
  const approvedVisibility =
    call.nextApprovedTool === "save_page"
      ? args.approvedVisibility === "people"
        ? "people"
        : "link"
      : undefined;
  const proposed = proposedSource(ctx, restored?.source ?? current, args);
  if (!proposed.ok) return { error: proposed.error, unchanged: true };
  const { source } = proposed;
  const check = checkPageSource(source);
  if (!check.ok) {
    return { error: "The page has problems; nothing was saved.", problems: check.errors };
  }
  // A page can be shared by link, so it never stores a value this run keeps secret.
  if (containsSecret([source, check.code, args.data, ...Object.values(sources)], ctx.secrets)) {
    return {
      error: "The page contains a secret value; nothing was saved. Remove it and save again.",
      unchanged: true,
    };
  }

  const writeTool = await liveWriteTool(ctx, source);
  if (writeTool) {
    return {
      error: `The page reads live from ${writeTool}, which can change data. A live source may only use a read-only tool; nothing was saved.`,
      unchanged: true,
    };
  }

  const listProblem = await pageListProblem(ctx, source);
  if (listProblem) return { error: `${listProblem} Nothing was saved.`, unchanged: true };
  const connectsLists = Object.keys(pageCollectionBindings(source)).length > 0;
  if (connectsLists && page?.visibility === "link")
    return {
      error:
        "Anyone with the link can open this page, so it can't show lists. Ask the user to share it with people instead; nothing was saved.",
      unchanged: true,
    };

  const kept = keptPageImageNames(previousImages, sources, source);
  if (kept.length > PAGE_IMAGES_MAX)
    return { error: `A page shows at most ${PAGE_IMAGES_MAX} images.`, unchanged: true };
  const unused = Object.keys(sources).filter((name) => !kept.includes(name));
  const used = Object.fromEntries(Object.entries(sources).filter(([name]) => kept.includes(name)));
  const prepared = await preparePageImages(ctx, call, used);
  if ("problems" in prepared)
    return {
      error: "Some images could not be added; nothing was saved.",
      problems: prepared.problems,
      unchanged: true,
    };
  if (Object.keys(prepared.images).length && !deps.artifacts)
    return { error: "File storage is unavailable, so pictures cannot be saved.", unchanged: true };
  const { staged, discard } = await stagePageImages(ctx, page?.id, prepared.images);

  const unapproved =
    page !== null &&
    !call.bypassApproval &&
    call.nextApprovedTool !== "save_page" &&
    !(await neverAsks(ctx));
  let saved: { pageId: string; version: number; title: string };
  try {
    const { kept: keptFiles, ...committed } = await deps.prisma.$transaction(async (tx) => {
      const syncPin = async (targetPageId: string) => {
        if (pin === undefined) return;
        if (pin) {
          const existingPin = await tx.sidebarPin.findUnique({
            where: { userId_pageId: { userId: run.userId, pageId: targetPageId } },
            select: { id: true },
          });
          if (!existingPin) {
            const last = await tx.sidebarPin.findFirst({
              where: { spaceId: run.spaceId, userId: run.userId },
              orderBy: { position: "desc" },
              select: { position: true },
            });
            await tx.sidebarPin.create({
              data: {
                spaceId: run.spaceId,
                userId: run.userId,
                pageId: targetPageId,
                position: (last?.position ?? 0) + 1024,
              },
            });
          }
        } else {
          await tx.sidebarPin.deleteMany({
            where: { spaceId: run.spaceId, userId: run.userId, pageId: targetPageId },
          });
        }
      };
      if (!page) {
        const created = await tx.page.create({
          data: {
            spaceId: run.spaceId,
            userId: run.userId,
            botId: bot.id,
            groupId: conversationGroupId(ctx),
            memberUserId: ctx.privateMemberUserId,
            title: title!,
            ...appIcon,
            versions: {
              create: {
                version: 1,
                title: title!,
                source,
                code: check.code,
                abilities: check.abilities,
              },
            },
          },
        });
        await syncPin(created.id);
        const stored = await storePageImages(tx, created, {}, staged, source);
        if (stored.kept.length)
          await tx.pageVersion.updateMany({
            where: { pageId: created.id, version: 1 },
            data: { images: stored.images },
          });
        return { pageId: created.id, version: 1, title: created.title, kept: stored.kept };
      }
      const version = page.currentVersion + 1;
      // Conditional on the version this change was built from, so two saves never interleave.
      // A save nobody approved also needs the page still private: sharing does not bump the
      // version, so a page shared since the approval check would publish it.
      // With no new title the page keeps its current one, even a rename made after the read.
      const moved = await tx.page.updateMany({
        where: {
          id: page.id,
          currentVersion: page.currentVersion,
          // A restore sets the title from the one it read, so a rename since then stops it.
          ...(restored ? { title: page.title } : {}),
          ...(unapproved
            ? { visibility: "private" }
            : approvedVisibility
              ? { visibility: { in: ["private", approvedVisibility] } }
              : {}),
          ...(connectsLists ? { NOT: { visibility: "link" } } : {}),
        },
        data: {
          currentVersion: version,
          title,
          ...appIcon,
          updatedAt: new Date(),
        },
      });
      if (moved.count === 0) throw new PageChangedError();
      await syncPin(page.id);
      let nextTitle =
        title ??
        (await tx.page.findUniqueOrThrow({ where: { id: page.id }, select: { title: true } }))
          .title;
      // A title saved before this run learned a secret is redacted before it is shown again.
      const kept = redactSecrets(nextTitle, ctx.secrets).slice(0, PAGE_TITLE_MAX_LENGTH);
      if (kept !== nextTitle) {
        nextTitle = kept;
        await tx.page.update({ where: { id: page.id }, data: { title: kept } });
      }
      const { images, kept: keptImages } = await storePageImages(
        tx,
        { id: page.id, spaceId: run.spaceId },
        previousImages,
        staged,
        source,
      );
      await tx.pageVersion.create({
        data: {
          pageId: page.id,
          version,
          title: nextTitle,
          source,
          code: check.code,
          abilities: check.abilities,
          images,
        },
      });
      return { pageId: page.id, version, title: nextTitle, kept: keptImages };
    });
    saved = committed;
    await discard(keptFiles);
  } catch (error) {
    await discard([]);
    if (error instanceof PageChangedError || isUniqueViolation(error)) {
      return { error: "The page changed while saving; read it again and retry.", unchanged: true };
    }
    throw error;
  }
  if (deps.events?.publishSpaceChange) {
    const change = page
      ? signalPage(deps.prisma, deps.events, page.id)
      : signalPageUsers(deps.events, [run.userId]);
    await bestEffort("signal page save", change);
    if (pin !== undefined) {
      await bestEffort("signal sidebar pins", deps.events.publishSpaceChange(run.spaceId, "pins"));
    }
  }
  const restoredFrom = restored?.createdAt.toISOString();
  const block: MessageBlock = { kind: "page", ...saved, restoredFrom };
  const linkText = saved.title.replace(/[\\[\]]/g, "\\$&");
  try {
    // A routine speaks only through its final reply, which may be silence, so refreshing a
    // page it already showed posts no card; its first save still does.
    if (!page || run.trigger !== "routine") await publishMessage(deps, run, "bot", [block]);
  } catch (error) {
    // The page is saved; only its card in the chat is missing, so the bot can still link it.
    return {
      ...saved,
      error: `The page was saved, but its card could not be posted in the chat (${
        error instanceof Error ? error.message : "unknown error"
      }). Link it in your reply as [${linkText}](page:${saved.pageId}).`,
    };
  }
  const result = {
    ...saved,
    ...pageSharingHint(page?.visibility),
    mention: `Mention it in your reply as [${linkText}](page:${saved.pageId})`,
  };
  const warnings = [
    ...(check.warnings ?? []),
    ...unused.map((name) => `Image ${name} was not saved: the source never shows image:${name}.`),
    ...missingImages(source, kept),
  ];
  return warnings.length ? { ...result, warnings } : result;
}

function missingImages(source: string, kept: string[]): string[] {
  return [...pageImageNames(source)]
    .filter((name) => !kept.includes(name))
    .map(
      (name) => `${PAGE_IMAGE_PREFIX}${name} is not one of this page's images, so it is left out.`,
    );
}

class PageChangedError extends Error {}

function parseAppIcon(
  args: Record<string, unknown>,
): { icon?: string; iconColor?: string } | string {
  const icon = argumentGiven(args.icon) ? args.icon : undefined;
  const iconColor = argumentGiven(args.iconColor) ? args.iconColor : undefined;
  if (icon !== undefined && !isPageIcon(icon))
    return "icon must be one of the page kit's icon names.";
  if (iconColor !== undefined && !PageIconColorSchema.safeParse(iconColor).success)
    return `iconColor must be one of ${PAGE_ICON_COLORS.join(", ")}.`;
  return {
    ...(icon !== undefined ? { icon } : {}),
    ...(iconColor !== undefined ? { iconColor: iconColor as string } : {}),
  };
}

export const pageTools: ToolHandlers = {
  async save_page(ctx, call) {
    return call.finish(await savePage(ctx, call));
  },
};
