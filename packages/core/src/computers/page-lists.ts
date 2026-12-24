import type {
  PageCollectionRead,
  PageCollectionWrite,
  PageMapPicture,
  PageMapView,
  ReadPageCollectionInput,
  WritePageCollectionInput,
} from "@rakazo/contracts";
import {
  PageAppCollectionReadBodySchema,
  PageAppCollectionWriteBodySchema,
  PageMapViewSchema,
} from "@rakazo/contracts";
import { followStream } from "../primitives/follow-stream.js";
import { userErrorMessage } from "../primitives/user-error.js";

type Read = Omit<ReadPageCollectionInput, "pageId">;
type Write = Omit<WritePageCollectionInput, "pageId">;
type PageListRequest = { id: string } & ({ read: Read } | { change: Write });

/** Tells a page its lists may have changed, so it reads them again. */
export const PAGE_LISTS_CHANGED = { type: "rakazo-page:lists-changed" };

/** What a page asked of one of its lists; null when it is not such a request. */
function pageListRequest(data: unknown): PageListRequest | null {
  if (!data || typeof data !== "object") return null;
  const { type, id, source, read, change } = data as Record<string, unknown>;
  if (type !== "rakazo-page:list" || typeof id !== "string" || !id || id.length > 64) return null;
  if (read && typeof read === "object") {
    const parsed = PageAppCollectionReadBodySchema.safeParse({ ...read, sourceId: source });
    return parsed.success ? { id, read: parsed.data } : null;
  }
  const parsed = PageAppCollectionWriteBodySchema.safeParse({ sourceId: source, change });
  return parsed.success ? { id, change: parsed.data } : null;
}

const answerTo = (id: string, result: { result: unknown } | { error: string }) => ({
  type: "rakazo-page:list-answer",
  id,
  ok: "result" in result,
  ...result,
});

/**
 * What a host keeps for one open page: it draws its maps and reads and changes its lists as the
 * person viewing, and tells the page when the server says they may have changed. A page changes nothing
 * until that person has clicked or typed in it, so opening one never does. The stream stays open
 * only while the page is on screen; the server signals as it opens, which catches up on return.
 */
export function createPageLists(options: {
  /** Draws a map's picture; without it, as in a preview, maps stay lists. */
  draw?: (view: PageMapView) => Promise<PageMapPicture>;
  /** Absent on a shared link, where a page shows no lists. */
  read?: (input: Read) => Promise<PageCollectionRead>;
  /** Absent where a page is only shown, as in a chat's preview. */
  write?: (input: Write) => Promise<PageCollectionWrite>;
  follow?: (signal: AbortSignal) => Promise<AsyncIterable<{ type: string }>>;
  visible?: { now: () => boolean; watch: (listener: (visible: boolean) => void) => () => void };
}) {
  const { draw, read, write, follow, visible } = options;
  let used = false;
  let push: ((message: object) => void) | undefined;
  let stopStream: (() => void) | undefined;
  let unwatch: (() => void) | undefined;

  function followChanges() {
    if (!follow || unwatch) return;
    const open = () => {
      stopStream ??= followStream(follow, (frame) => {
        if (frame.type === "tick") push?.(PAGE_LISTS_CHANGED);
      });
    };
    unwatch =
      visible?.watch((shown) => {
        if (shown) return open();
        stopStream?.();
        stopStream = undefined;
      }) ?? (() => {});
    if (!visible || visible.now()) open();
  }

  function drawMap(data: unknown, answer: (message: object) => void): boolean {
    const { type, id, view } = (data ?? {}) as Record<string, unknown>;
    if (!draw || type !== "rakazo-page:map" || typeof id !== "string") return false;
    const asked = PageMapViewSchema.safeParse(view);
    const send = (picture?: PageMapPicture) =>
      answer({ type: "rakazo-page:map-answer", id, ...picture });
    if (asked.success) void draw(asked.data).then(send, () => send());
    return true;
  }

  return {
    /** Answers a map or list request; false when the message is something else. */
    receive(data: unknown, acted: boolean, answer: (message: object) => void): boolean {
      const request = pageListRequest(data);
      if (!request) return drawMap(data, answer);
      if (acted) used = true;
      push = answer;
      followChanges();
      const result: Promise<object> | undefined =
        "read" in request ? read?.(request.read) : used ? write?.(request.change) : undefined;
      if (!result) {
        answer(answerTo(request.id, { error: "failed" }));
        return true;
      }
      void result.then(
        (value) => answer(answerTo(request.id, { result: value })),
        (error: unknown) =>
          answer(
            // The page has its own words for a failure without a message for people.
            answerTo(request.id, {
              error: userErrorMessage(error, { fallback: "failed", offline: "failed" }),
            }),
          ),
      );
      return true;
    },
    /** Ends the stream; a page that asks again starts it again. */
    stop() {
      unwatch?.();
      stopStream?.();
      unwatch = undefined;
      stopStream = undefined;
    },
  };
}

export type PageLists = ReturnType<typeof createPageLists>;
