import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { PageSectionAnchor, PageState } from "@rakazo/contracts";
import type { PageSelection } from "@rakazo/core";
import type { ComponentProps } from "react";
import { useCallback, useState } from "react";
import { PageFrame } from "./PageFrame";
import { PageLoading, PageNotice } from "./PageNotice";

/** How long a page may take to draw before the view offers to load it again. */
const FRAME_TIMEOUT_MS = 15_000;

export type PageDrawingState = ReturnType<typeof usePageDrawing>;

/**
 * Whether the page in `document` has drawn. The frame stays hidden until the page inside reports
 * it has, so neither a blank frame nor a browser error page shows; a page that never draws gets a
 * way to try again. A new document (an update, a theme change) has to draw again before it shows.
 */
export function usePageDrawing(
  document: string | null,
  waitingAllowed = true,
  routineVersion?: number,
) {
  const [drawn, setDrawn] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const stalled = timedOut && !drawn;
  const [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState({ document, routineVersion });
  if (shown.document !== document || shown.routineVersion !== routineVersion) {
    // A queued height from the old document must come from a different frame.
    if (shown.document !== document) setAttempt((count) => count + 1);
    setShown({ document, routineVersion });
    setDrawn(false);
    setTimedOut(false);
  }
  const waiting = document !== null && !drawn && !stalled && waitingAllowed;
  useTimeout(() => setTimedOut(true), waiting ? FRAME_TIMEOUT_MS : null, shown);
  const onDrawn = useCallback(() => setDrawn(true), []);
  const retry = useCallback(() => {
    setTimedOut(false);
    setAttempt((count) => count + 1);
  }, []);
  return { document, drawn, stalled, attempt, onDrawn, retry };
}

/** The page once it has drawn, a loading state until then, and a retry if it never does. */
export function PageDrawing({
  drawing,
  title,
  onReply,
  onAsk,
  onRunRoutine,
  routineVersion,
  onSource,
  lists,
  onComment,
  onSections,
  onSaveState,
  onClose,
}: {
  drawing: PageDrawingState;
  title: string;
  onReply?: (text: unknown) => void;
  routineVersion?: number;
  onRunRoutine?: (id: string) => void;
  onAsk?: ComponentProps<typeof PageFrame>["onAsk"];
  onSource?: ComponentProps<typeof PageFrame>["onSource"];
  lists?: ComponentProps<typeof PageFrame>["lists"];
  onComment?: (selection: PageSelection) => void;
  onSections?: (sections: PageSectionAnchor[]) => void;
  onSaveState?: (values: PageState) => void;
  onClose?: () => void;
}) {
  const { t } = useLingui();
  const { document, drawn, stalled, attempt, onDrawn, retry } = drawing;
  return (
    <>
      {document !== null && !stalled ? (
        <div
          key={`${attempt}:${routineVersion ?? ""}`}
          className={`h-full transition-opacity duration-200 motion-reduce:transition-none ${drawn ? "opacity-100" : "opacity-0"}`}
        >
          <PageFrame
            document={document}
            title={title}
            interactive
            onReply={onReply}
            onAsk={onAsk}
            onRunRoutine={onRunRoutine}
            onSource={onSource}
            lists={lists}
            onComment={onComment}
            onSections={onSections}
            onSaveState={onSaveState}
            onHeight={onDrawn}
            onEscape={onClose}
          />
        </div>
      ) : null}
      {stalled ? (
        <PageNotice
          title={t`This page couldn't load`}
          detail={t`Check your connection and try again.`}
          onRetry={retry}
          onClose={onClose}
        />
      ) : !drawn ? (
        <PageLoading />
      ) : null}
    </>
  );
}
