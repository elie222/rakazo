import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { CircleHelp } from "lucide-react";
import { useEffect, useState } from "react";

export type PendingAsk = { messageId: string; text: string };

/**
 * The oldest request the person can answer whose card is not on screen, as one pill above the
 * composer. Clicking it scrolls to the card; nothing opens on its own, so typing is never cut off.
 */
export function PendingAsks({
  requests,
  onOpen,
}: {
  requests: readonly PendingAsk[];
  onOpen: (messageId: string) => void;
}) {
  const { t } = useLingui();
  const inView = useRowsInView(requests.map((request) => request.messageId));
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
 * The ids among `ids` whose transcript rows are at least half on screen. A row scrolled out of
 * the transcript is clipped by it, so the viewport is the root.
 */
function useRowsInView(ids: readonly string[]) {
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
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.messageId;
          if (!id) continue;
          if (entry.intersectionRatio >= 0.5) visible.add(id);
          else visible.delete(id);
        }
        publish();
      },
      { threshold: 0.5 },
    );
    // Rows mount and unmount as the transcript pages and jumps, so follow them.
    const sync = () => {
      let removed = false;
      for (const id of wanted) {
        const row = document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
        const previous = rows.get(id);
        if (row === previous) continue;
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
      observer.disconnect();
    };
  }, [key]);
  return inView;
}
