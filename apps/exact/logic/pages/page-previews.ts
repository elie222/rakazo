import type { PageDetail } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { KEPT, rethrowBake, rpc } from "../api/client.ts";
import { drawPage } from "./page-view.ts";
import { isGone, sharingLabel } from "./pages.ts";

type Preview = Result<"pagePreviewFrames">["items"][number];
const MAX_RECENT_PREVIEW_FILES = 32;
type PreviewFile = { key: string; file: Promise<string>; revision: number; retry: boolean };
const latestPreviews = new Map<string, PreviewFile>();
const recentPreviews = new Set<PreviewFile>();
type PreviewView = { routeId: string; shown: Set<PreviewFile>; previous: Set<PreviewFile> };
const previewViews = new Map<string, PreviewView>();
const pendingPreviews = new Set<Set<PreviewFile>>();

function forgetPreview(entry: PreviewFile) {
  recentPreviews.delete(entry);
  if (latestPreviews.get(entry.key) === entry) latestPreviews.delete(entry.key);
}

function trimPreviewFiles(storage: Storage) {
  if (recentPreviews.size <= MAX_RECENT_PREVIEW_FILES) return;
  const inUse = new Set<PreviewFile>();
  for (const view of previewViews.values()) {
    for (const entry of view.shown) inUse.add(entry);
    for (const entry of view.previous) inUse.add(entry);
  }
  for (const batch of pendingPreviews) {
    for (const entry of batch) inUse.add(entry);
  }
  for (const entry of recentPreviews) {
    if (recentPreviews.size <= MAX_RECENT_PREVIEW_FILES) break;
    if (inUse.has(entry)) continue;
    forgetPreview(entry);
    void bestEffort(
      "remove old Exact page preview",
      entry.file.then(async (url) => {
        if (url) await storage.fs.rm(url);
      }),
    );
  }
}

function previewFile(
  store: Store,
  storage: Storage,
  space: string | null,
  page: PageDetail,
  theme: string,
  revision: number,
  scrollPreview: boolean,
  loading: Set<PreviewFile>,
) {
  const key = JSON.stringify([space, page.id, page.version, theme, scrollPreview]);
  const previous = latestPreviews.get(key);
  if (previous && (!previous.retry || previous.revision === revision)) {
    loading.add(previous);
    recentPreviews.delete(previous);
    recentPreviews.add(previous);
    return previous.file;
  }

  // A partial preview stays readable while a later refresh replaces it.
  const file = drawPage(store, storage, { ...page, pageId: page.id }, theme, {
    preview: true,
    scrollPreview,
    space,
  }).then(
    ({ file, retry }) => {
      if (!file) forgetPreview(entry);
      entry.retry = retry;
      return file;
    },
    (error: unknown) => {
      forgetPreview(entry);
      throw error;
    },
  );
  const entry: PreviewFile = { key, file, revision, retry: false };
  latestPreviews.set(key, entry);
  recentPreviews.add(entry);
  loading.add(entry);
  return entry.file;
}

export function forgetPagePreviews() {
  latestPreviews.clear();
  recentPreviews.clear();
  previewViews.clear();
  pendingPreviews.clear();
}

export const pagePreviewSources: Pick<Sources, "pagePreviewFrames"> = {
  pagePreviewFrames: async (
    [kind, id, windowName, routeId, space, rows, theme, revision, scrollPreview],
    store,
    storage,
  ) => {
    const chat = `${kind}:${id}`;
    if (!rows.length) {
      if (previewViews.get(windowName)?.routeId === routeId) previewViews.delete(windowName);
      trimPreviewFiles(storage);
      return { chat, space, items: [] };
    }
    const previous = previewViews.get(windowName);
    const loading = new Set<PreviewFile>();
    const view = {
      routeId,
      shown: previous?.shown ?? new Set<PreviewFile>(),
      previous: previous?.previous ?? new Set<PreviewFile>(),
    };
    previewViews.set(windowName, view);
    pendingPreviews.add(loading);
    const selectedSpace = store.get(KEPT.space);
    const token = store.get(KEPT.token);
    const reads = new Map<string, Promise<PageDetail>>();
    function read(pageId: string, version?: number, recheck = false) {
      const key = JSON.stringify([pageId, version, recheck]);
      const existing = reads.get(key);
      if (existing) return existing;
      const pending = rpc(store, "pages/get", { pageId, version }, { space });
      reads.set(key, pending);
      return pending;
    }

    async function missingNow(pageId: string) {
      try {
        await read(pageId, undefined, true);
        return false;
      } catch (error) {
        rethrowBake(error);
        return isGone(error);
      }
    }

    try {
      const items = await Promise.all(
        rows.map(async ({ rowId, pageId, postedVersion, superseded }): Promise<Preview> => {
          const empty = { rowId, title: "", sharing: "", file: "", gone: false, failed: false };
          let current: PageDetail;
          try {
            current = await read(pageId);
          } catch (error) {
            rethrowBake(error);
            return { ...empty, gone: isGone(error), failed: !isGone(error) };
          }

          const detail = {
            ...empty,
            title: current.title,
            sharing: sharingLabel(current.visibility),
          };
          let shown = current;
          if (superseded && current.version !== postedVersion) {
            try {
              shown = await read(pageId, postedVersion);
            } catch (error) {
              rethrowBake(error);
              if (isGone(error) && (await missingNow(pageId))) return { ...detail, gone: true };
              return { ...detail, failed: true };
            }
          }

          if (store.get(KEPT.token) !== token || store.get(KEPT.space) !== selectedSpace)
            return empty;
          try {
            const file = await previewFile(
              store,
              storage,
              space,
              shown,
              theme,
              revision,
              scrollPreview,
              loading,
            );
            return { ...detail, file };
          } catch (error) {
            rethrowBake(error);
            return { ...detail, failed: true };
          }
        }),
      );
      if (previewViews.get(windowName) === view) {
        // The host can still be mounting iframes from the preceding answer.
        view.previous = view.shown;
        view.shown = loading;
      }
      return { chat, space, items };
    } finally {
      pendingPreviews.delete(loading);
      trimPreviewFiles(storage);
    }
  },
};
