import type { PageComment, PageImages, PageReview, PageSectionAnchor } from "@rakazo/contracts";
import type { PageCommentSubmission } from "@rakazo/core/page-review";
import {
  pageCommentActions,
  pageCommentSubmission,
  pageSectionChoices,
} from "@rakazo/core/page-review";
import {
  loadPageScripts,
  PAGE_LIBRARIES,
  PAGE_RUNTIME_PATH,
  pageLibraryPath,
  pageReviewSections,
  pageStateRequest,
  pageViewerDocument,
  withSandboxedArtifactCsp,
} from "@rakazo/core/page-viewer";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { ApiError, KEPT, reply, rethrowBake, rpc } from "../api/client.ts";
import { viewerRuntime } from "../api/viewer-runtime.ts";
import { keepMadeFile } from "../thread/attachments.ts";
import { NO_ACTION, readPageAction } from "./page-actions.ts";
import { scrollablePagePreview } from "./page-preview-shell.ts";
import { isGone } from "./pages.ts";

const ERROR_TITLE = "This page couldn't be shown.";
const pageScripts = new Map(
  [PAGE_RUNTIME_PATH, ...PAGE_LIBRARIES.map(pageLibraryPath)].map((path) => [
    path,
    viewerRuntime(path, ERROR_TITLE),
  ]),
);

async function pageImages(
  store: Store,
  pageId: string,
  version: number,
  images: PageImages,
  space?: string | null,
) {
  const read = await Promise.all(
    Object.entries(images ?? {}).map(async ([name, imageId]) => {
      try {
        const image = await rpc(
          store,
          "pageReviews/image",
          { pageId, version, imageId },
          { space },
        );
        return { name, src: image.src, retry: false };
      } catch (error) {
        rethrowBake(error);
        return { name, src: "", retry: !(error instanceof ApiError && error.status === 404) };
      }
    }),
  );
  return {
    sources: Object.fromEntries(read.filter(({ src }) => src).map(({ name, src }) => [name, src])),
    retry: read.some(({ retry }) => retry),
  };
}

let drawn = 0;

/**
 * A page as one document in a file, for a sandboxed frame: each drawing is a new file, so the
 * frame loads it afresh. The file path is empty when the session ended while it was made.
 */
export async function drawPage(
  store: Store,
  storage: Storage,
  page: { pageId: string; code: string; images: PageImages; version: number },
  theme: string,
  options: {
    review?: boolean;
    anchor?: PageSectionAnchor;
    state?: PageReview["readerState"];
    chat?: boolean;
    ask?: boolean;
    confirmActions?: boolean;
    preview?: boolean;
    scrollPreview?: boolean;
    space?: string | null;
  },
) {
  drawn += 1;
  let retry = false;
  const file = await keepMadeFile(storage, `page-${page.pageId}`, `${drawn}.html`, async () => {
    const [kit, images] = await Promise.all([
      loadPageScripts(page.code, (path) => pageScripts.get(path)!.read(store)),
      pageImages(store, page.pageId, page.version, page.images, options.space),
    ]);
    retry = images.retry;
    const document = withSandboxedArtifactCsp(
      pageViewerDocument({
        runtime: kit,
        code: page.code,
        images: images.sources,
        theme: theme === "dark" ? "dark" : "light",
        errorTitle: ERROR_TITLE,
        touch: !options.preview,
        scrollPreview: options.scrollPreview,
        reply: options.chat,
        ask: options.ask,
        confirmActions: options.confirmActions,
        review: options.review,
        reviewAnchor: options.anchor?.section,
        reviewAnchorOccurrence: options.anchor?.sectionOccurrence,
        state: options.state,
      }),
    );
    return options.scrollPreview ? scrollablePagePreview(document) : document;
  });
  return { file, retry };
}

function problemText(error: unknown): string {
  return error instanceof ApiError && error.code === "UNREACHABLE"
    ? "Can’t reach the server."
    : "Can’t load this page.";
}

/** Sections each page version said it has, for the review's section picker. */
const reported = new Map<string, PageSectionAnchor[]>();
let lastSubmission: PageCommentSubmission | undefined;

function statusLabel(comment: PageComment, current: number): string {
  const revision = comment.revision;
  if (revision?.status === "published" && typeof revision.resultVersion === "number")
    return `Published in revision ${revision.resultVersion}`;
  if (revision?.status === "cancelled") return "Request cancelled";
  if (comment.version !== current) return "Earlier revision";
  if (revision?.status === "pending") return "Bot draft requested";
  if (revision?.status === "ready") return "Draft ready";
  if (revision?.status === "failed") return "Bot couldn't draft a revision";
  return comment.resolvedAt ? "Resolved" : "";
}

type Reviewed = Result<"pageReviewed">;
const NO_REVIEW: Reviewed = {
  read: true,
  gone: false,
  problem: "",
  title: "",
  file: "",
  version: 0,
  latest: true,
  owner: false,
  saves: false,
};

export const pageViewSources: Pick<
  Sources,
  | "pageShown"
  | "heardPage"
  | "pageReviewed"
  | "pageSections"
  | "pageComments"
  | "commentPage"
  | "resolveComment"
  | "askRevision"
  | "publishRevision"
> = {
  // The newest version of a page, drawn as the reader left it.
  pageShown: async ([pageId, theme, space], store, storage) => {
    const empty = {
      read: true,
      gone: false,
      problem: "",
      title: "",
      file: "",
      saves: false,
      space: "",
      chatKind: "",
      chatId: "",
      ask: false,
    };
    try {
      const drawnSpace = space || store.get(KEPT.space) || "";
      const page = await rpc(store, "pages/get", { pageId }, { space: drawnSpace || null });
      const chatId = page.groupId ?? page.botId ?? "";
      const chatKind = page.groupId ? "group" : "bot";
      const ask = Boolean(chatId) && page.abilities?.includes("ask") === true;
      const { file } = await drawPage(store, storage, { ...page, pageId }, theme, {
        state: page.readerState,
        chat: Boolean(chatId),
        ask,
        confirmActions: true,
        space: drawnSpace || null,
      });
      return {
        ...empty,
        title: page.title,
        file,
        saves: page.readerState !== undefined,
        space: drawnSpace,
        chatKind,
        chatId,
        ask,
      };
    } catch (error) {
      rethrowBake(error);
      if (isGone(error)) return { ...empty, gone: true };
      return { ...empty, problem: problemText(error) };
    }
  },

  // What a page posted: what its reader typed, kept when the page keeps it, or its sections.
  heardPage: async ([pageId, version, saves, text, frame, space], store) => {
    const empty = { error: "", sections: false, action: NO_ACTION };
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return empty;
    }
    const sections = pageReviewSections(message);
    if (sections) {
      reported.set(`${pageId}:${version}`, sections);
      return { ...empty, sections: true };
    }
    const values = saves ? pageStateRequest(message) : null;
    if (!values) return { ...empty, action: readPageAction(message, frame) };
    const { error } = await reply(async () => {
      await rpc(
        store,
        "pageReviews/saveState",
        { pageId, values },
        {
          space: frame ? space || null : undefined,
        },
      );
    });
    return { ...empty, error: error && "Your changes aren't saved. Check your connection." };
  },

  // A version of a page under review, or the owner's draft revision of it.
  pageReviewed: async ([pageId, version, draftId, theme, section, occurrence], store, storage) => {
    let page: PageReview;
    try {
      page = await rpc(store, "pageReviews/get", version > 0 ? { pageId, version } : { pageId });
    } catch (error) {
      rethrowBake(error);
      if (isGone(error)) return { ...NO_REVIEW, gone: true };
      return { ...NO_REVIEW, problem: problemText(error) };
    }
    const shown = {
      ...NO_REVIEW,
      title: page.title,
      version: page.version,
      latest: page.version === page.currentVersion,
      owner: page.owner,
      saves: !draftId && page.readerState !== undefined,
    };
    try {
      const content =
        draftId && page.owner
          ? await rpc(store, "pageReviews/draft", { pageId, requestId: draftId })
          : page;
      const { file } = await drawPage(
        store,
        storage,
        { pageId, code: content.code, images: content.images, version: page.version },
        theme,
        {
          review: !draftId,
          anchor: section
            ? { section, ...(occurrence >= 0 ? { sectionOccurrence: occurrence } : {}) }
            : undefined,
          state: draftId ? undefined : page.readerState,
        },
      );
      return { ...shown, file };
    } catch (error) {
      rethrowBake(error);
      return { ...shown, problem: problemText(error) };
    }
  },

  pageSections: ([pageId, version]) =>
    Promise.resolve(
      pageSectionChoices(reported.get(`${pageId}:${version}`) ?? []).map(({ value, label }) => ({
        value,
        label,
      })),
    ),

  pageComments: async ([pageId, cursor], store) => {
    const [page, comments] = await Promise.all([
      rpc(store, "pageReviews/get", { pageId }),
      rpc(store, "pageReviews/comments", cursor ? { pageId, cursor } : { pageId }),
    ]);
    return {
      items: comments.items.map((comment) => {
        const actions = pageCommentActions(page, comment);
        return {
          id: comment.id,
          section: comment.section,
          occurrence: comment.sectionOccurrence ?? -1,
          author: comment.author ?? "Deleted account",
          at: Date.parse(comment.createdAt),
          body: comment.body,
          status: statusLabel(comment, page.currentVersion),
          version: comment.version,
          resolved: comment.resolvedAt !== null,
          canResolve: actions.canResolve,
          canAsk: actions.canAsk,
          retryOf: comment.revision?.id ?? "",
          draftId: actions.draftId ?? "",
        };
      }),
      next: comments.nextCursor ?? "",
    };
  },

  // `section` is a picked section's value, or the name typed when the page named none. A retry of
  // the same comment keeps its submission id, so the server keeps it once.
  commentPage: ([pageId, version, section, picked, body], store) =>
    reply(async () => {
      const choice = picked
        ? pageSectionChoices(reported.get(`${pageId}:${version}`) ?? []).find(
            ({ value }) => value === section,
          )?.anchor
        : { section };
      if (!choice) return;
      const submission = pageCommentSubmission({ version, ...choice, body }, lastSubmission);
      lastSubmission = submission;
      await rpc(store, "pageReviews/comment", { pageId, ...submission });
      lastSubmission = undefined;
    }),

  resolveComment: ([pageId, commentId, resolved], store) =>
    reply(async () => {
      await rpc(store, "pageReviews/resolve", { pageId, commentId, resolved });
    }),

  askRevision: ([pageId, commentId, retryOf], store) =>
    reply(async () => {
      await rpc(
        store,
        "pageReviews/askRevision",
        retryOf ? { pageId, commentId, retryOf } : { pageId, commentId },
      );
    }),

  publishRevision: ([pageId, requestId], store) =>
    reply(async () => {
      await rpc(store, "pageReviews/publish", { pageId, requestId });
    }),
};
