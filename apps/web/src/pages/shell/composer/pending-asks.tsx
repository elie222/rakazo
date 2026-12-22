import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { CircleHelp } from "lucide-react";
import type { RefObject } from "react";
import { use, useEffect, useState } from "react";
import { PointPanelContext } from "../point-ask/point-panel-context";

export type PendingAsk = { messageId: string; text: string; seq: number };

/**
 * The oldest request the person can answer whose card is not on screen, as one pill above the
 * composer. Clicking it scrolls to the card; nothing opens on its own, so typing is never cut off.
 */
export function PendingAsks({
  requests: all,
  scrollRef,
  onOpen,
}: {
  requests: readonly PendingAsk[];
  /** The transcript's scroller. */
  scrollRef: RefObject<HTMLElement | null>;
  onOpen: (messageId: string) => void;
}) {
  const { t } = useLingui();
  // Point and Ask shows only the current exchange, so an older card has no row to jump to.
  const panel = use(PointPanelContext);
  const requests = panel
    ? all.filter(({ messageId: id, seq }) => panel.inExchange({ id, seq }, panel.since))
    : all;
  const inView = useRowsInView(
    requests.map((request) => request.messageId),
    scrollRef,
  );
  const offScreen = requests.filter((request) => !inView.has(request.messageId));
  const next = offScreen[0];
  if (!next) return null;
  const others = offScreen.length - 1;
  const question = next.text || t`A request is waiting for your answer`;
  return (
    <div className="flex justify-center px-6 pb-2">
      <Button
        data-testid="pending-ask"
        variant="floating"
        size="sm"
        className="pointer-events-auto max-w-full shadow-md"
        aria-label={
          others > 0
            ? t`Go to the request: ${question}. ${plural(others, { one: "# more is waiting.", other: "# more are waiting." })}`
            : t`Go to the request: ${question}`
        }
        onClick={() => onOpen(next.messageId)}
      >
        <CircleHelp aria-hidden="true" data-icon="inline-start" />
        <span className="truncate">{question}</span>
        {others > 0 ? (
          <span aria-hidden="true" className="shrink-0 text-muted-foreground tabular-nums">
            +{others}
          </span>
        ) : null}
      </Button>
    </div>
  );
}

/**
 * The ids among `ids` whose transcript rows are on screen: at least half of the row shows, or the
 * row is so tall that it fills at least half of the transcript. The floating header and composer
 * cover the scroll padding, so a row behind them does not count.
 */
function useRowsInView(ids: readonly string[], scrollRef: RefObject<HTMLElement | null>) {
  const [inView, setInView] = useState<ReadonlySet<string>>(() => new Set());
  const key = ids.join("\n");
  useEffect(() => {
    if (!key || typeof IntersectionObserver === "undefined") {
      setInView(new Set());
      return;
    }
    const wanted = key.split("\n");
    const rows = new Map<string, Element>();
    const visible = new Set<string>();
    const publish = () => setInView(new Set(visible));
    let scroller: HTMLElement | null = null;
    let observer: IntersectionObserver | null = null;
    const observe = (root: HTMLElement) => {
      const { scrollPaddingTop, scrollPaddingBottom } = getComputedStyle(root);
      const inset = (padding: string) => -(Number.parseFloat(padding) || 0);
      return new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const id = (entry.target as HTMLElement).dataset.messageId;
            if (!id) continue;
            const height = entry.rootBounds?.height ?? 0;
            const fills = height > 0 && entry.intersectionRect.height >= height / 2;
            if (entry.intersectionRatio >= 0.5 || fills) visible.add(id);
            else visible.delete(id);
          }
          publish();
        },
        {
          root,
          rootMargin: `${inset(scrollPaddingTop)}px 0px ${inset(scrollPaddingBottom)}px 0px`,
          // Steps small enough to notice when a tall row starts to fill the transcript.
          threshold: Array.from({ length: 21 }, (_, step) => step / 20),
        },
      );
    };
    // Rows mount and unmount as the transcript pages and jumps, so follow them.
    const sync = () => {
      let removed = false;
      // Another chat mounts another scroller.
      if (scrollRef.current !== scroller) {
        observer?.disconnect();
        rows.clear();
        removed = visible.size > 0;
        visible.clear();
        scroller = scrollRef.current;
        observer = scroller ? observe(scroller) : null;
      }
      for (const id of wanted) {
        const row = scroller?.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
        const previous = rows.get(id);
        if (row === previous || !observer) continue;
        if (previous) observer.unobserve(previous);
        if (row) {
          rows.set(id, row);
          observer.observe(row);
        } else {
          rows.delete(id);
          removed = visible.delete(id) || removed;
        }
      }
      if (removed) publish();
    };
    const mutations = new MutationObserver(sync);
    mutations.observe(document.body, { childList: true, subtree: true });
    sync();
    return () => {
      mutations.disconnect();
      observer?.disconnect();
    };
  }, [key, scrollRef]);
  return inView;
}
