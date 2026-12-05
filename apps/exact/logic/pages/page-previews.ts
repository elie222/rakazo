import type { PageDetail } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { KEPT, rethrowBake, rpc } from "../api/client.ts";
import { drawPage } from "./page-view.ts";
import { isGone, sharingLabel } from "./pages.ts";

type Preview = Result<"pagePreviewFrames">["items"][number];
type PreviewFiles = Map<string, Promise<string>>;
const MAX_PREVIEW_FILES = 32;
const previewFiles: PreviewFiles = new Map();

function previewFile(
  store: Store,
  storage: Storage,
  space: string | null,
  page: PageDetail,
  theme: string,
) {
  const key = JSON.stringify([space, page.id, page.version, theme]);
  const previous = previewFiles.get(key);
  if (previous) {
    previewFiles.delete(key);
    previewFiles.set(key, previous);
    return previous;
  }

  const file = drawPage(store, storage, { ...page, pageId: page.id }, theme, {
    preview: true,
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
  const oldest =
    previewFiles.size > MAX_PREVIEW_FILES ? previewFiles.entries().next().value : undefined;
  if (oldest) {
    previewFiles.delete(oldest[0]);
    void bestEffort(
      "remove old Exact page preview",
      oldest[1].then(async (url) => {
        if (url) await storage.fs.rm(url);
      }),
    );
  }
  return file;
}

export function forgetPagePreviews() {
  previewFiles.clear();
}

export const pagePreviewSources: Pick<Sources, "pagePreviewFrames"> = {
  pagePreviewFrames: async ([kind, id, space, rows, theme], store, storage) => {
    const chat = `${kind}:${id}`;
    if (!rows.length) return { chat, space, items: [] };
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
          const file = await previewFile(store, storage, space, shown, theme);
          return { ...detail, file };
        } catch (error) {
          rethrowBake(error);
          return { ...detail, failed: true };
        }
      }),
    );
    return { chat, space, items };
  },
};
