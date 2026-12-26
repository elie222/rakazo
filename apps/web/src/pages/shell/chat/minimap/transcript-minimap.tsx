import { useLingui } from "@lingui/react/macro";
import type { useTimeout } from "@rakazo/chat-ui/hooks";
import type { ThreadMessage } from "@rakazo/contracts";
import { cn } from "@rakazo/ui-web";
import type { RefObject } from "react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  activeMinimapItemId,
  buildMinimapItems,
  minimapFitsViewport,
  syncProportionalScrollTop,
} from "../../../../lib/chat/transcript-minimap";
import { useEventListener } from "../../../../lib/use-event-listener";

const HOVER_CLOSE_DELAY_MS = 150;

/**
 * Right-edge conversation minimap for long desktop/web transcripts. Renders a calm monochrome
 * tick rail at rest and reveals a scrollable prompt list on hover or keyboard focus.
 */
export const TranscriptMinimap = memo(function TranscriptMinimap({
  scrollRef,
  messages,
  preview,
  useTimer,
  onBeforeJump,
  onJumpFallback,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  messages: readonly ThreadMessage[];
  preview: (message: ThreadMessage) => string;
  useTimer: typeof useTimeout;
  onBeforeJump: (scrollTop: number) => void;
  onJumpFallback: (messageId: string) => void;
}) {
  const { t } = useLingui();
  const items = useMemo(() => buildMinimapItems(messages, preview), [messages, preview]);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(() => scrollRef.current);
  const [fits, setFits] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [closeTimer, setCloseTimer] = useState<{ nonce: number } | null>(null);

  const navRef = useRef<HTMLElement>(null);
  const pointerInsideRef = useRef(false);
  const rowMapRef = useRef<Map<string, HTMLElement>>(new Map());
  const mountedRowsRef = useRef<Array<{ id: string; row: HTMLElement }>>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const ticksRef = useRef<HTMLDivElement>(null);
  const spyRaf = useRef<number | null>(null);

  useLayoutEffect(() => {
    setScrollEl(scrollRef.current);
  }, [scrollRef]);

  useTimer(
    () => {
      setCloseTimer(null);
      if (pointerInsideRef.current || navRef.current?.contains(document.activeElement)) return;
      setExpanded(false);
      setHoveredId(null);
    },
    closeTimer ? HOVER_CLOSE_DELAY_MS : null,
    closeTimer,
  );

  const refreshRowCache = useCallback(() => {
    const scroller = scrollRef.current;
    const rowMap = new Map<string, HTMLElement>();
    const mounted: Array<{ id: string; row: HTMLElement }> = [];
    if (scroller && items.length > 0) {
      const wanted = new Set(items.map((item) => item.id));
      for (const row of scroller.querySelectorAll<HTMLElement>("[data-message-id]")) {
        const id = row.dataset.messageId;
        if (id && wanted.has(id)) rowMap.set(id, row);
      }
      for (const item of items) {
        const row = rowMap.get(item.id);
        if (row) mounted.push({ id: item.id, row });
      }
    }
    rowMapRef.current = rowMap;
    mountedRowsRef.current = mounted;
  }, [scrollRef, items]);

  const syncScrollSpy = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller || items.length === 0) {
      setFits(false);
      return;
    }
    const nextFits = minimapFitsViewport(scroller);
    setFits((prev) => (prev === nextFits ? prev : nextFits));
    if (!nextFits) return;
    if (mountedRowsRef.current.length === 0) refreshRowCache();
    let stale = false;
    let nextActive = activeMinimapItemId(
      scroller,
      mountedRowsRef.current,
      (entry) => {
        if (!entry.row.isConnected) stale = true;
        return entry.row.getBoundingClientRect().top;
      },
      items.at(-1)?.id ?? null,
    );
    if (stale) {
      refreshRowCache();
      nextActive = activeMinimapItemId(
        scroller,
        mountedRowsRef.current,
        (entry) => entry.row.getBoundingClientRect().top,
        items.at(-1)?.id ?? null,
      );
    }
    setActiveId((prev) => (prev === nextActive ? prev : nextActive));
  }, [scrollRef, items, refreshRowCache]);

  const scheduleSpy = useCallback(() => {
    if (spyRaf.current !== null) return;
    spyRaf.current = requestAnimationFrame(() => {
      spyRaf.current = null;
      syncScrollSpy();
    });
  }, [syncScrollSpy]);

  useEffect(() => {
    return () => {
      if (spyRaf.current !== null) cancelAnimationFrame(spyRaf.current);
    };
  }, []);

  useLayoutEffect(() => {
    refreshRowCache();
    syncScrollSpy();
  }, [refreshRowCache, syncScrollSpy]);

  useEffect(() => {
    if (!scrollEl) return;
    const observed = new Set<Element>();
    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            refreshRowCache();
            scheduleSpy();
          })
        : null;

    const syncObservedChildren = () => {
      if (!resizeObserver) return;
      const current = new Set<Element>(Array.from(scrollEl.children));
      for (const el of observed) {
        if (!current.has(el)) {
          resizeObserver.unobserve(el);
          observed.delete(el);
        }
      }
      for (const el of current) {
        if (!observed.has(el)) {
          resizeObserver.observe(el);
          observed.add(el);
        }
      }
    };

    resizeObserver?.observe(scrollEl);
    syncObservedChildren();

    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            syncObservedChildren();
            refreshRowCache();
            scheduleSpy();
          })
        : null;
    mutationObserver?.observe(scrollEl, { childList: true });

    return () => {
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
    };
  }, [scrollEl, refreshRowCache, scheduleSpy]);

  useEventListener(scrollEl, "scroll", scheduleSpy, { passive: true });

  // Center the active prompt inside the drawer when opened without scrolling outer ancestors.
  useEffect(() => {
    if (!expanded || !activeId) return;
    const list = listRef.current;
    const activeButton = list?.querySelector<HTMLElement>(
      `[data-minimap-item="${CSS.escape(activeId)}"]`,
    );
    if (!list || !activeButton) return;
    list.scrollTop = Math.max(
      0,
      activeButton.offsetTop - list.clientHeight / 2 + activeButton.offsetHeight / 2,
    );
  }, [expanded, activeId]);

  // Keep the active tick visible in the collapsed rail when scrolling very long threads.
  useEffect(() => {
    if (expanded || !activeId) return;
    const ticks = ticksRef.current;
    const activeTick = ticks?.querySelector<HTMLElement>(
      `[data-minimap-tick="${CSS.escape(activeId)}"]`,
    );
    if (!ticks || !activeTick) return;
    const top = activeTick.offsetTop;
    const bottom = top + activeTick.offsetHeight;
    if (top < ticks.scrollTop) ticks.scrollTop = top;
    else if (bottom > ticks.scrollTop + ticks.clientHeight) {
      ticks.scrollTop = bottom - ticks.clientHeight;
    }
  }, [expanded, activeId]);

  const openPanel = useCallback(() => {
    setCloseTimer(null);
    setExpanded(true);
  }, []);

  const scheduleClosePanel = useCallback(() => {
    setCloseTimer((prev) => ({ nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  const closePanelNow = useCallback(() => {
    setCloseTimer(null);
    setExpanded(false);
    setHoveredId(null);
  }, []);

  const handleSelect = useCallback(
    (id: string, viaPointer: boolean) => {
      setActiveId(id);
      if (
        viaPointer &&
        document.activeElement instanceof HTMLElement &&
        navRef.current?.contains(document.activeElement)
      ) {
        document.activeElement.blur();
      }
      const scroller = scrollRef.current;
      const cached = rowMapRef.current.get(id);
      const row = cached?.isConnected
        ? cached
        : (scroller?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`) ?? null);
      if (scroller && row) {
        onBeforeJump(scroller.scrollTop);
        const reducedMotion =
          window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
        const scrollPaddingTop =
          Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
        const targetTop =
          scroller.scrollTop +
          (row.getBoundingClientRect().top - scroller.getBoundingClientRect().top) -
          scrollPaddingTop;
        scroller.scrollTo({
          top: Math.max(0, targetTop),
          behavior: reducedMotion ? "auto" : "smooth",
        });
        if (typeof row.animate === "function") {
          row.animate(
            reducedMotion
              ? [{ backgroundColor: "var(--muted)" }, { backgroundColor: "var(--muted)" }]
              : [
                  { backgroundColor: "transparent" },
                  { backgroundColor: "var(--muted)" },
                  { backgroundColor: "transparent" },
                ],
            { duration: 1200 },
          );
        }
        return;
      }
      onJumpFallback(id);
    },
    [scrollRef, onBeforeJump, onJumpFallback],
  );

  if (items.length === 0 || !fits) return null;

  return (
    <nav
      ref={navRef}
      aria-label={t`Conversation outline`}
      data-testid="transcript-minimap"
      data-open={expanded ? "true" : "false"}
      onMouseEnter={() => {
        pointerInsideRef.current = true;
        openPanel();
      }}
      onMouseLeave={() => {
        pointerInsideRef.current = false;
        scheduleClosePanel();
      }}
      onFocus={openPanel}
      onBlur={(event) => {
        if (
          !event.currentTarget.contains(event.relatedTarget as Node | null) &&
          !pointerInsideRef.current
        ) {
          closePanelNow();
        }
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        closePanelNow();
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      }}
      className="pointer-events-none absolute end-2 top-1/2 z-20 hidden -translate-y-1/2 select-none md:flex print:hidden"
    >
      <div
        className={cn(
          "pointer-events-auto flex items-center rounded-xl border p-1.5 transition-colors duration-100 motion-reduce:transition-none",
          expanded
            ? "border-border bg-popover text-popover-foreground shadow-md"
            : "border-transparent bg-transparent shadow-none",
        )}
      >
        <div
          ref={listRef}
          data-testid="transcript-minimap-list"
          onScroll={(event) => {
            const ticks = ticksRef.current;
            if (!ticks) return;
            const nextTop = syncProportionalScrollTop(event.currentTarget, ticks);
            if (nextTop !== null) ticks.scrollTop = nextTop;
          }}
          className={cn(
            "rk-scroll flex flex-col gap-0.5 transition-all duration-100 motion-reduce:transition-none",
            expanded
              ? "me-1 max-h-96 w-60 overflow-y-auto opacity-100"
              : "pointer-events-none max-h-0 w-0 overflow-hidden opacity-0",
          )}
        >
          {items.map((item) => {
            const isActive = item.id === activeId;
            const isHovered = item.id === hoveredId;
            return (
              <button
                key={item.id}
                type="button"
                data-minimap-item={item.id}
                aria-current={isActive ? "location" : undefined}
                title={item.label}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setHoveredId(item.id)}
                onMouseLeave={() => setHoveredId((prev) => (prev === item.id ? null : prev))}
                onClick={(event) => handleSelect(item.id, event.detail > 0)}
                className={cn(
                  "w-full shrink-0 truncate rounded-lg px-2.5 py-1.5 text-start text-body-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 motion-reduce:transition-none",
                  isActive
                    ? "bg-accent font-medium text-foreground"
                    : isHovered
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        <div
          ref={ticksRef}
          aria-hidden="true"
          className="flex max-h-96 w-5 flex-col items-end overflow-y-auto py-1 [scrollbar-width:none]"
        >
          {items.map((item) => {
            const isActive = item.id === activeId;
            const isHovered = item.id === hoveredId;
            return (
              <button
                key={item.id}
                type="button"
                tabIndex={-1}
                data-minimap-tick={item.id}
                data-active={isActive ? "true" : undefined}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setHoveredId(item.id)}
                onMouseLeave={() => setHoveredId((prev) => (prev === item.id ? null : prev))}
                onClick={() => handleSelect(item.id, true)}
                className="flex h-3 w-5 shrink-0 items-center justify-end"
              >
                <span
                  className={cn(
                    "block h-0.5 rounded-full transition-all duration-150 motion-reduce:transition-none",
                    isActive
                      ? "w-5 bg-foreground"
                      : isHovered
                        ? "w-4 bg-muted-foreground"
                        : "w-3 bg-muted-foreground/40",
                  )}
                />
              </button>
            );
          })}
        </div>
      </div>
    </nav>
  );
});
