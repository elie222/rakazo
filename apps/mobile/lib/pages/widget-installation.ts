import { PAGE_APP_API_PATH } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";

export type WidgetStore = {
  pageWidgetId?(id: string): string | null;
  preparePageWidget(json: string): Promise<string>;
  savePageWidget(id: string, json: string | null): void;
  clearPageWidgets?(): void;
};

/** Keep the working installation until its replacement has a reading and is on disk. */
export async function replaceWidget(input: {
  store: WidgetStore;
  pageId: string;
  binding: string;
  base: string;
  current: () => boolean;
  install: () => Promise<{ appId: string; token: string }>;
  revoke: (appId: string) => Promise<unknown>;
}) {
  const { store, pageId, binding, base, current } = input;
  const previous = store.pageWidgetId?.(pageId);
  const { appId, token } = await input.install();
  let saved = false;
  try {
    if (!current()) return false;
    const endpoint = `${base}${PAGE_APP_API_PATH}/widget?binding=${binding}`;
    const prepared = await store.preparePageWidget(
      JSON.stringify({ pageId, appId, token, endpoint }),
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
