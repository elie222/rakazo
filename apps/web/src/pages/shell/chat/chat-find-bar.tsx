import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import { Button } from "@rakazo/ui-web";
import { ChevronDown, ChevronUp } from "lucide-react";
import type { RefObject } from "react";
import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { findNavigation } from "../../../lib/chat/transcript-scroll";
import { findTextRanges, revealHandoff, sameStart } from "./chat-find";

const MATCHES = "rk-find";
const CURRENT = "rk-find-current";
const REFRESH_MS = 250;
const HISTORY_LOADING = "data-history-loading";

function loadingHistory(scope: HTMLElement) {
  return scope.querySelector(`[${HISTORY_LOADING}]`);
}

// Changes to the bar's own count do not invalidate the transcript.
function chatChanged(records: MutationRecord[]) {
  return records.some((record) => {
    const target = record.target instanceof Element ? record.target : record.target.parentElement;
    return !target?.closest('[data-testid="chat-find"]');
  });
}

/**
 * Centers the match itself in each scrolling box from the innermost out to the transcript, since
 * it may sit deep in a tall or wide code block or a capped detail that scrolls on its own.
 */
function reveal(range: Range) {
  revealHandoff(range);
  const scroller = range.startContainer.parentElement?.closest('[data-testid="transcript"]');
  if (!scroller) return;
  findNavigation.set(scroller, Symbol());
  for (let box = range.startContainer.parentElement; box; box = box.parentElement) {
    const match = range.getBoundingClientRect();
    const view = box.getBoundingClientRect();
    if (box.scrollWidth > box.clientWidth && (match.left < view.left || match.right > view.right)) {
      box.scrollLeft += match.left - view.left - (view.width - match.width) / 2;
    }
    if (box === scroller || box.scrollHeight > box.clientHeight) {
      box.scrollTop += match.top - view.top - (view.height - match.height) / 2;
    }
    if (box === scroller) break;
  }
}

function setHighlights(name: string, all: Range[]) {
  // Painting needs the CSS Custom Highlight API; without it Enter still scrolls to each match.
  if (typeof CSS === "undefined" || !("highlights" in CSS) || typeof Highlight === "undefined") {
    return;
  }
  // One range at a time: a short query in a long chat can match more ranges than a call takes.
  const matches = new Highlight();
  for (const range of all) matches.add(range);
  if (all.length) CSS.highlights.set(name, matches);
  else CSS.highlights.delete(name);
}

function clearHighlights() {
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return;
  CSS.highlights.delete(MATCHES);
  CSS.highlights.delete(CURRENT);
}

/** Finds text in the open chat's loaded messages, the desktop app's Cmd/Ctrl+F. */
export function ChatFindBar({
  scope,
  query,
  stepRef,
  pending,
}: {
  /** The chat column. The transcript inside it remounts when a chat's history loads. */
  scope: RefObject<HTMLElement | null>;
  query: string;
  pending: () => (1 | -1)[];
  stepRef: RefObject<((by: 1 | -1) => void) | null>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [found, setFound] = useState<{ ranges: Range[]; index: number; closed?: boolean }>({
    ranges: [],
    index: 0,
  });
  const { ranges } = found;
  // Moving a keyed table row relocates live ranges to its parent. Keep the original text node.
  const anchor = useMemo(() => {
    const hit = found.ranges[found.index];
    return hit && { startContainer: hit.startContainer, startOffset: hit.startOffset };
  }, [found]);
  const [rendering, setRendering] = useState(false);
  const waitingOnRenderer = useRef(false);

  const mutations = useRef<MutationObserver | null>(null);
  const dirty = useRef(false);
  const [rescan, setRescan] = useState<object | null>(null);

  function scan(transcript: HTMLElement, newQuery = false) {
    setRescan(null);
    const steps = pending();
    if (newQuery) waitingOnRenderer.current = false;
    const historyPending = !!loadingHistory(transcript);
    const loading = !!transcript.querySelector("[data-search-pending]");
    setRendering(loading || historyPending);
    if (steps.length && historyPending) {
      if (newQuery) setFound({ ranges: [], index: 0 });
      return;
    }
    // A queued Previous must wrap over the complete set, even on a timed rescan.
    if (steps.length && waitingOnRenderer.current && loading) return;
    dirty.current = false;
    const next = findTextRanges(transcript, query);
    waitingOnRenderer.current = !next.length && loading && !!steps.length;
    if (!next.length) {
      if (!loading) steps.length = 0;
      setFound({ ranges: next, index: 0 });
      return;
    }

    // Live updates preserve the selected hit, even if its handoff was closed.
    const selected = newQuery ? undefined : anchor;
    const kept = selected ? next.findIndex((range) => sameStart(range, selected)) : -1;
    let index = kept >= 0 ? kept : selected ? Math.min(found.index, next.length - 1) : 0;
    const hidden = !!next[index]?.startContainer.parentElement?.closest(
      "[data-handoff-body][hidden]",
    );
    if (!selected && hidden) index = -1;
    const navigate = newQuery || steps.length > 0;
    for (const by of steps.splice(0)) index = stepIndex(index, by, next.length);
    if (navigate && index >= 0) reveal(next[index]!);
    setFound({ ranges: next, index, closed: hidden && !navigate });
  }

  const refresh = useEffectEvent(scan);
  useTimeout(
    () => {
      if (scope.current) scan(scope.current);
    },
    rescan ? REFRESH_MS : null,
    rescan,
  );

  // A new query selects its first match unless a closed handoff needs explicit navigation.
  // Refreshes preserve the selection as replies stream and older history arrives.
  useEffect(() => {
    setRescan(null);
    const transcript = scope.current;
    if (!transcript || !query.trim()) {
      setFound({ ranges: [], index: 0 });
      return;
    }
    refresh(transcript, true);
    // A streaming reply changes the transcript many times a second; rescanning a few times a
    // second keeps the count current without searching on every token.
    const observer = new MutationObserver((records) => {
      if (!chatChanged(records)) return;
      dirty.current = true;
      // Settle queued keys before a later live reply can supply the first match.
      if (
        pending().length &&
        !loadingHistory(transcript) &&
        (!waitingOnRenderer.current || !transcript.querySelector("[data-search-pending]"))
      ) {
        refresh(transcript);
      } else setRescan((pending) => pending ?? {});
    });
    mutations.current = observer;
    observer.observe(transcript, {
      childList: true,
      subtree: true,
      characterData: true,
      // Opening or closing a disclosure (a tool step) changes which text is visible.
      attributeFilter: [
        HISTORY_LOADING,
        "data-search-pending",
        "hidden",
        "open",
        "aria-expanded",
        "data-open",
        "data-closed",
      ],
    });
    return () => {
      observer.disconnect();
      mutations.current = null;
    };
  }, [query, scope, pending]);

  const disabled = !query.trim() || (!ranges.length && !rendering);
  const current = found.index;
  const currentRange = found.closed ? undefined : ranges[current];

  useLayoutEffect(() => setHighlights(MATCHES, ranges), [ranges]);
  useLayoutEffect(() => setHighlights(CURRENT, currentRange ? [currentRange] : []), [currentRange]);
  useEffect(() => clearHighlights, []);

  function step(by: 1 | -1) {
    const transcript = scope.current;
    if (!query.trim() || !transcript) return;
    // Wait for older messages to settle, but keep known hits usable during media rendering.
    if (loadingHistory(transcript)) {
      waitingOnRenderer.current = false;
      pending().push(by);
      return;
    }
    // A prepend may have committed before the observer callback is delivered.
    if (chatChanged(mutations.current?.takeRecords() ?? []) || dirty.current || pending().length) {
      pending().push(by);
      scan(transcript);
      return;
    }
    if (!ranges.length) {
      if (transcript.querySelector("[data-search-pending]")) {
        pending().push(by);
        waitingOnRenderer.current = true;
      }
      return;
    }
    const index = stepIndex(current, by, ranges.length);
    setFound({ ranges, index });
    reveal(ranges[index]!);
  }

  useImperativeHandle(stepRef, () => step);

  return (
    <>
      {query.trim() ? (
        <span
          className="shrink-0 px-1 text-label tabular-nums text-muted-foreground"
          aria-live="polite"
          aria-busy={rendering && ranges.length === 0}
        >
          {ranges.length === 0
            ? rendering
              ? "…"
              : t`No matches`
            : `${found.closed ? 0 : current + 1}/${ranges.length}`}
        </span>
      ) : null}
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t`Previous match`}
        disabled={disabled}
        onClick={() => step(-1)}
      >
        <ChevronUp size={16} strokeWidth={1.8} />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t`Next match`}
        disabled={disabled}
        onClick={() => step(1)}
      >
        <ChevronDown size={16} strokeWidth={1.8} />
      </Button>
    </>
  );
}

function stepIndex(current: number, by: 1 | -1, count: number) {
  const start = by === -1 && current === -1 ? 0 : current;
  return (start + by + count) % count;
}
