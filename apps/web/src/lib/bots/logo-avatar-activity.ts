import type { ProductEvent } from "@rakazo/contracts";
import type { LogoAvatarActivitySnapshot } from "@rakazo/core";
import { createLogoAvatarActivityStore } from "@rakazo/core";

/** Client-owned projection; clear when the authenticated identity changes. */
const projection = createLogoAvatarActivityStore();
let identity: string | null | undefined;
let epoch = 0;
let serial = 0;
const currentSource = (source: string) =>
  !source.startsWith("web-avatar-") || source.startsWith(`web-avatar-${epoch}-`);
export const webLogoAvatarActivity = {
  ...projection,
  apply(source: string, event: ProductEvent) {
    if (currentSource(source)) projection.apply(source, event);
  },
  hydrate(source: string, snapshot: LogoAvatarActivitySnapshot) {
    if (currentSource(source)) projection.hydrate(source, snapshot);
  },
  clear() {
    epoch++;
    projection.clear();
  },
};
export const newLogoAvatarActivitySource = () => `web-avatar-${epoch}-${++serial}`;

/** Settled auth only: a pending/unreachable session must not look like logout. */
export function syncWebLogoAvatarIdentity(userId: string | null) {
  if (identity === userId) return;
  identity = userId;
  webLogoAvatarActivity.clear();
}

/** Own activity only while this physical feed is connected; replay is filtered upstream. */
export async function openLogoAvatarActivityFeed(
  source: string,
  snapshot: LogoAvatarActivitySnapshot | null,
  cursor: number,
  signal: AbortSignal,
  connect: () => Promise<AsyncIterable<ProductEvent>>,
): Promise<AsyncIterable<ProductEvent>> {
  webLogoAvatarActivity.resetSource(source);
  if (signal.aborted) {
    return (async function* () {})();
  }
  // A replacement can reuse the source before this connection or its last read settles.
  let cleared = false;
  const clear = () => {
    if (cleared) return;
    cleared = true;
    signal.removeEventListener("abort", clear);
    webLogoAvatarActivity.resetSource(source);
  };
  signal.addEventListener("abort", clear);
  let stream: AsyncIterable<ProductEvent>;
  try {
    if (snapshot)
      webLogoAvatarActivity.hydrate(source, {
        ...snapshot,
        cursor: Math.max(cursor, snapshot.cursor),
      });
    if (signal.aborted) return (async function* () {})();
    stream = await connect();
  } catch (error) {
    clear();
    throw error;
  }
  if (signal.aborted) return (async function* () {})();
  return (async function* () {
    try {
      for await (const event of stream) yield event;
    } finally {
      clear();
    }
  })();
}
