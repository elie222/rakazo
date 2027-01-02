import type { ThreadMessage } from "@rakazo/contracts";
import type { VirtualItem } from "@tanstack/react-virtual";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import type { ReactNode, RefObject } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** Chats up to this many visible rows render directly; longer chats window mounted rows. */
const VIRTUALIZE_THRESHOLD = 40;
const ESTIMATED_ROW_HEIGHT = 72;
const VIRTUAL_ROW_GAP = 8;
const VIRTUAL_OVERSCAN = 10;
const INITIAL_RECT = { width: 800, height: 800 };

type TranscriptListItem =
  | { kind: "message"; message: ThreadMessage }
  | { kind: "voiceChat"; key: string; messages: ThreadMessage[] };

/** Finds the index of the row containing `messageId`, including inside a grouped voice chat. */
export function findTranscriptItemIndex(
  items: readonly TranscriptListItem[],
  messageId: string,
): number {
  return items.findIndex((item) =>
    item.kind === "voiceChat"
      ? item.messages.some((message) => message.id === messageId)
      : item.message.id === messageId,
  );
}

/**
 * Windows long chat transcripts with `@tanstack/react-virtual`. Short threads and unmeasured
 * test DOMs (`clientHeight === 0`) stay in normal flow, and in-chat Find mounts every row.
 */
export function useTranscriptVirtualizer({
  count,
  scrollRef,
  mountAll,
  jumping,
  hasHeader,
  getItemKey,
}: {
  count: number;
  scrollRef: RefObject<HTMLDivElement | null>;
  mountAll: boolean;
  /** A requested jump picks the place itself. */
  jumping: boolean;
  hasHeader: boolean;
  getItemKey: (index: number) => string;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [hasViewportHeight, setHasViewportHeight] = useState(true);
  const [scrollMargin, setScrollMargin] = useState(0);
  // A used row holds what the reader did in it (a draft, playback, opened steps), so it stays mounted.
  const usedRows = useRef(new Set<VirtualItem["key"]>());

  const syncViewportHeight = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    setHasViewportHeight(element.clientHeight > 0);
  }, [scrollRef]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    syncViewportHeight();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncViewportHeight);
    observer.observe(element);
    return () => observer.disconnect();
  }, [scrollRef, syncViewportHeight]);

  const enabled = hasViewportHeight && count > VIRTUALIZE_THRESHOLD;

  useLayoutEffect(() => {
    // In normal flow the list has no box of its own, so its first row tells where it starts.
    const start = enabled ? listRef.current : listRef.current?.firstElementChild;
    if (!(start instanceof HTMLElement)) return;
    const next = start.offsetTop;
    setScrollMargin((prev) => (prev === next ? prev : next));
  }, [enabled, hasHeader]);

  // On for short threads too, so their row heights are known once they start windowing.
  const virtualizer = useVirtualizer({
    count,
    enabled: hasViewportHeight,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    measureElement: (element) => element.getBoundingClientRect().height || ESTIMATED_ROW_HEIGHT,
    overscan: VIRTUAL_OVERSCAN,
    gap: VIRTUAL_ROW_GAP,
    scrollMargin,
    initialRect: INITIAL_RECT,
    getItemKey,
    // Holds the row at the top of the screen when older rows load above it. The transcript
    // follows its end itself, so the library must never count as being there.
    anchorTo: enabled && !jumping ? "end" : "start",
    scrollEndThreshold: -1,
    rangeExtractor: (range) => {
      if (mountAll) return Array.from({ length: range.count }, (_, index) => index);
      const indexes = new Set(defaultRangeExtractor(range));
      for (let index = 0; index < range.count; index += 1) {
        if (usedRows.current.has(getItemKey(index))) indexes.add(index);
      }
      return [...indexes].sort((a, b) => a - b);
    },
    useFlushSync: false,
  });
  // In normal flow the browser already holds the reader's place.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = enabled ? undefined : () => false;

  const virtualItems: VirtualItem[] = enabled ? virtualizer.getVirtualItems() : [];
  const totalSize = enabled ? virtualizer.getTotalSize() : 0;
  // Every index: used rows can stay first and last while the window between them moves.
  const rangeKey = virtualItems.map((item) => item.index).join();

  return {
    enabled,
    listRef,
    scrollMargin,
    totalSize,
    virtualItems,
    rangeKey,
    keepRow: (key: VirtualItem["key"]) => usedRows.current.add(key),
    getItemKey,
    measureElement: virtualizer.measureElement,
    scrollToIndex: virtualizer.scrollToIndex,
    syncViewportHeight,
  };
}

export function VirtualizedTranscriptList<T>({
  items,
  virtual,
  renderItem,
}: {
  items: readonly T[];
  virtual: ReturnType<typeof useTranscriptVirtualizer>;
  renderItem: (item: T, index: number) => ReactNode;
}) {
  const rows = virtual.enabled
    ? virtual.virtualItems
    : items.map((_, index) => ({ index, key: virtual.getItemKey(index), start: undefined }));
  // Both layouts share one element tree, so rows stay mounted when a thread starts windowing.
  return (
    <div
      ref={virtual.listRef}
      data-testid={virtual.enabled ? "transcript-virtual-list" : undefined}
      style={
        virtual.enabled
          ? {
              height: `${virtual.totalSize}px`,
              width: "100%",
              position: "relative",
              flexShrink: 0,
            }
          : { display: "contents" }
      }
    >
      {rows.map(({ index, key, start }) => {
        const item = items[index];
        if (!item) return null;
        return (
          <div
            key={key}
            data-index={index}
            data-virtual-top={start}
            ref={virtual.measureElement}
            onClickCapture={() => virtual.keepRow(key)}
            onFocusCapture={() => virtual.keepRow(key)}
            className="flex flex-col gap-2 hover:z-[1] focus-within:z-[1]"
            style={
              start === undefined
                ? undefined
                : {
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${start - virtual.scrollMargin}px)`,
                  }
            }
          >
            {renderItem(item, index)}
          </div>
        );
      })}
    </div>
  );
}
