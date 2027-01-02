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
 * Windows long chat transcripts with `@tanstack/react-virtual` while keeping short threads,
 * in-chat Find, and unmeasured test DOMs (`clientHeight === 0`) directly rendered.
 */
export function useTranscriptVirtualizer({
  count,
  scrollRef,
  disabled,
  following,
  hasHeader,
  getItemKey,
}: {
  count: number;
  scrollRef: RefObject<HTMLDivElement | null>;
  disabled: boolean;
  /** Whether the chat is following its latest message. */
  following: RefObject<boolean>;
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

  const enabled = !disabled && hasViewportHeight && count > VIRTUALIZE_THRESHOLD;

  useLayoutEffect(() => {
    if (!enabled) return;
    const list = listRef.current;
    if (!list) return;
    const next = list.offsetTop;
    setScrollMargin((prev) => (prev === next ? prev : next));
  }, [enabled, hasHeader]);

  const virtualizer = useVirtualizer({
    count,
    enabled,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    measureElement: (element) => element.getBoundingClientRect().height || ESTIMATED_ROW_HEIGHT,
    overscan: VIRTUAL_OVERSCAN,
    gap: VIRTUAL_ROW_GAP,
    scrollMargin,
    initialRect: INITIAL_RECT,
    getItemKey,
    rangeExtractor: (range) => {
      const indexes = new Set(defaultRangeExtractor(range));
      for (let index = 0; index < range.count; index += 1) {
        if (usedRows.current.has(getItemKey(index))) indexes.add(index);
      }
      return [...indexes].sort((a, b) => a - b);
    },
    useFlushSync: false,
  });
  // The list holds the rows in view as others are measured, unless the chat is following its end
  // and moves itself. Asked at each row: a reader can leave the end between two renders.
  Object.defineProperty(virtualizer, "shouldAdjustScrollPositionOnItemSizeChange", {
    configurable: true,
    get: () => (following.current ? () => false : undefined),
  });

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
  if (!virtual.enabled) {
    return items.map((item, index) => renderItem(item, index));
  }
  return (
    <div
      ref={virtual.listRef}
      data-testid="transcript-virtual-list"
      style={{
        height: `${virtual.totalSize}px`,
        width: "100%",
        position: "relative",
        flexShrink: 0,
      }}
    >
      {virtual.virtualItems.map((virtualItem) => {
        const item = items[virtualItem.index];
        if (!item) return null;
        return (
          <div
            key={virtualItem.key}
            data-index={virtualItem.index}
            data-virtual-top={virtualItem.start}
            ref={virtual.measureElement}
            onClickCapture={() => virtual.keepRow(virtualItem.key)}
            onFocusCapture={() => virtual.keepRow(virtualItem.key)}
            className="flex flex-col gap-2 hover:z-[1] focus-within:z-[1]"
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              transform: `translateY(${virtualItem.start - virtual.scrollMargin}px)`,
            }}
          >
            {renderItem(item, virtualItem.index)}
          </div>
        );
      })}
    </div>
  );
}
