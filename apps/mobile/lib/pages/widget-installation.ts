import { PAGE_APP_API_PATH } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";

export type WidgetStore = {
  pageWidgetId?(id: string): string | null;
  pageWidgetSpace?(id: string): string | null;
  updatePageWidget(pageId: string, spaceId: string, endpoint: string): Promise<string | null>;
  preparePageWidget(json: string): Promise<string>;
  savePageWidget(id: string, json: string | null): void;
  clearPageWidgets?(): void;
};

/** Keep the working installation until its replacement has a reading and is on disk. */
export async function replaceWidget(input: {
  store: WidgetStore;
  pageId: string;
  spaceId: string;
  binding: string;
  base: string;
  current: () => boolean;
  install: () => Promise<{ appId: string; token: string }>;
  revoke: (appId: string) => Promise<unknown>;
}) {
  const { store, pageId, spaceId, binding, base, current } = input;
  const previous = store.pageWidgetId?.(pageId);
  const endpoint = `${base}${PAGE_APP_API_PATH}/widget?binding=${binding}`;
  if (previous) {
    const updated = await store.updatePageWidget(pageId, spaceId, endpoint);
    if (!current()) return false;
    if (updated) {
      store.savePageWidget(pageId, updated);
      return true;
    }
  }
  const { appId, token } = await input.install();
  let saved = false;
  try {
    if (!current()) return false;
    const prepared = await store.preparePageWidget(
      JSON.stringify({ pageId, spaceId, appId, token, endpoint }),
    );
    if (!current()) return false;
    store.savePageWidget(pageId, prepared);
    saved = true;
    return true;
  } finally {
    const unused = saved ? previous : appId;
    if (unused) await bestEffort("remove unused widget installation", input.revoke(unused));
  }
}
