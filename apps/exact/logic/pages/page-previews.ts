import type { PageDetail } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { KEPT, rethrowBake, rpc } from "../api/client.ts";
import { drawPage } from "./page-view.ts";
import { isGone, sharingLabel } from "./pages.ts";

type Preview = Result<"pagePreviewFrames">["items"][number];
const MAX_RECENT_PREVIEW_FILES = 32;
const previewFiles = new Map<string, Promise<string>>();
type PreviewView = { routeId: string; shown: Set<string>; previous: Set<string> };
const previewViews = new Map<string, PreviewView>();
const pendingPreviews = new Set<Set<string>>();

function trimPreviewFiles(storage: Storage) {
  if (previewFiles.size <= MAX_RECENT_PREVIEW_FILES) return;
  const inUse = new Set<string>();
  for (const view of previewViews.values()) {
    for (const key of view.shown) inUse.add(key);
    for (const key of view.previous) inUse.add(key);
  }
  for (const keys of pendingPreviews) {
    for (const key of keys) inUse.add(key);
  }
  for (const [key, file] of previewFiles) {
    if (previewFiles.size <= MAX_RECENT_PREVIEW_FILES) break;
    if (inUse.has(key)) continue;
    previewFiles.delete(key);
    void bestEffort(
      "remove old Exact page preview",
      file.then(async (url) => {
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
  scrollPreview: boolean,
  loading: Set<string>,
) {
  const key = JSON.stringify([space, page.id, page.version, theme, scrollPreview]);
  loading.add(key);
  const previous = previewFiles.get(key);
  if (previous) {
    previewFiles.delete(key);
    previewFiles.set(key, previous);
    return previous;
  }

  const file = drawPage(store, storage, { ...page, pageId: page.id }, theme, {
    preview: true,
    scrollPreview,
    space,
  }).then(
    (result) => {
      if (!result && previewFiles.get(key) === file) previewFiles.delete(key);
      return result;
    },
    (error: unknown) => {
      if (previewFiles.get(key) === file) previewFiles.delete(key);
      throw error;
    },
  );
  previewFiles.set(key, file);
  return file;
}

export function forgetPagePreviews() {
  previewFiles.clear();
  previewViews.clear();
  pendingPreviews.clear();
}

export const pagePreviewSources: Pick<Sources, "pagePreviewFrames"> = {
  pagePreviewFrames: async (
    [kind, id, windowName, routeId, space, rows, theme, scrollPreview],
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
    const loading = new Set<string>();
    const view = {
      routeId,
      shown: previous?.shown ?? new Set<string>(),
      previous: previous?.previous ?? new Set<string>(),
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
