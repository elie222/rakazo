import { useExternalLinkOpener } from "@rakazo/chat-ui/web";
import type { PageSectionAnchor, PageState } from "@rakazo/contracts";
import type { PageLists, PageSelection } from "@rakazo/core";
import {
  pageAskAnswer,
  pageAskRequest,
  pageCopyRequest,
  pageCopyResult,
  pageLinkRequest,
  pageReviewSections,
  pageRoutineActionRequest,
  pageSelectionRequest,
  pageSourceAnswer,
  pageSourceRequest,
  pageStateRequest,
} from "@rakazo/core";
import { leaveFullscreen } from "@rakazo/ui-web";
import type { CSSProperties } from "react";
import { useCallback, useRef, useState } from "react";
import { writeClipboard } from "../../lib/copy-text";
import { pageFrameHeight } from "../../lib/pages/page-cards";
import { desktopBridge } from "../../lib/platform/desktop";
import { SandboxedHtmlViewer } from "../messages/SandboxedHtmlViewer";
import { FullscreenNotice } from "./FullscreenNotice";

/**
 * For actions that go on in the app, which a page in fullscreen or holding the pointer blocks.
 * Resolves once the page has left, so that what comes next is seen and takes the focus.
 */
async function handOver(answer: (message: object) => void) {
  answer({ type: "rakazo-page:release-pointer" });
  await leaveFullscreen();
}

/**
 * A page document in the sandboxed viewer. Only an `interactive` frame acts for its page (copy,
 * open a link, offer a reply), and only right after the person used that frame: the viewer
 * shell vouches for a click or key inside it, the frame still has focus, and that click or key
 * has not been used for another action yet. Previews draw only.
 * An interactive frame prints whole: on paper it keeps the width the page was drawn at, so the
 * page's last reported height still fits it, and the browser scales it to the paper.
 */
export function PageFrame({
  document,
  title,
  interactive = false,
  onHeight,
  previewScrollTop,
  onReply,
  onAsk,
  onRunRoutine,
  onSource,
  lists,
  onComment,
  onSections,
  onSaveState,
  onEscape,
}: {
  document: string;
  title: string;
  interactive?: boolean;
  onHeight?: (height: number) => void;
  /** The card's scroll position in the preview document's unscaled pixels. */
  previewScrollTop?: number;
  /** Where a page's reply button puts its text; without it the page offers no replies. */
  onReply?: (text: unknown) => void;
  /**
   * Sends a page's question to its bot; without it the page asks nothing. `leavePage` is for a
   * question that needs the person in the app first; otherwise the page keeps the screen.
   */
  onAsk?: (text: string, leavePage: () => Promise<void>) => Promise<string | null>;
  onRunRoutine?: (id: string) => void;
  /**
   * Reads a live source as the person viewing; without it the page keeps its snapshots. Only an
   * interactive frame is answered, and the page supplies nothing but the source's id.
   */
  onSource?: (
    id: string,
    push: (result: { value?: unknown; asOf?: unknown; error?: unknown }) => void,
  ) => Promise<{ value?: unknown; asOf?: unknown; error?: unknown }>;
  /** Reads the page's lists as the person viewing, and changes them from an interactive frame. */
  lists?: PageLists;
  onComment?: (selection: PageSelection) => void;
  onSections?: (sections: PageSectionAnchor[]) => void;
  onSaveState?: (values: PageState) => void;
  onEscape?: () => void;
}) {
  const { open, dialog } = useExternalLinkOpener();
  const box = useRef<HTMLDivElement>(null);
  const [drawnAt, setDrawnAt] = useState<CSSProperties | undefined>(undefined);
  const usedGesture = useRef<string | null>(null);
  const scrollablePreview = previewScrollTop !== undefined;
  const receive = useCallback(
    (data: unknown, answer: (message: object) => void, focused: boolean) => {
      if (!data || typeof data !== "object") return;
      const message = data as {
        type?: unknown;
        height?: unknown;
        scrollHeight?: unknown;
        text?: unknown;
        gesture?: unknown;
      };
      if (message.type === "rakazo-page:height" && typeof message.height === "number") {
        const height = pageFrameHeight(message.height);
        if (interactive && box.current) {
          setDrawnAt({
            "--page-width": `${box.current.offsetWidth}px`,
            "--page-height": `${height}px`,
          } as CSSProperties);
        }
        const scrollHeight = message.scrollHeight;
        onHeight?.(
          scrollablePreview &&
            typeof scrollHeight === "number" &&
            Number.isFinite(scrollHeight) &&
            scrollHeight >= 0
            ? pageFrameHeight(scrollHeight)
            : height,
        );
        return;
      }
      const sections = onSections && pageReviewSections(data);
      if (sections) onSections(sections);
      const values = interactive && onSaveState ? pageStateRequest(data) : null;
      if (values) {
        onSaveState?.(values);
        return;
      }
      const source = interactive && onSource ? pageSourceRequest(data) : null;
      if (source) {
        // `push` carries the readings the host makes on the server's signals, to this page alone.
        const push = (result: { value?: unknown; asOf?: unknown; error?: unknown }) =>
          answer(pageSourceAnswer(source.id, result));
        void onSource?.(source.id, push).then(
          (result) => answer(pageSourceAnswer(source.id, result)),
          () => answer(pageSourceAnswer(source.id, null)),
        );
        return;
      }
      const { gesture } = message;
      const fresh =
        interactive && focused && typeof gesture === "string" && gesture !== usedGesture.current;
      if (lists?.receive(data, fresh, answer)) return;
      const ask = interactive ? pageAskRequest(data) : null;
      if (ask && onAsk) {
        // A page waits on every question, so one it may not send is answered at once.
        if (!fresh) {
          answer(pageAskAnswer(ask.id, null));
          return;
        }
        usedGesture.current = gesture;
        void onAsk(ask.text, () => handOver(answer)).then((text) =>
          answer(pageAskAnswer(ask.id, text)),
        );
        return;
      }
      if (!fresh) return;
      const selection = pageSelectionRequest(data);
      if (selection && onComment) {
        usedGesture.current = gesture;
        void handOver(answer).then(() => onComment(selection));
        return;
      }
      const routineId = pageRoutineActionRequest(data);
      if (routineId && onRunRoutine) {
        usedGesture.current = gesture;
        void handOver(answer).then(() => onRunRoutine(routineId));
        return;
      }
      const copy = pageCopyRequest(data);
      const url = copy ? null : pageLinkRequest(data);
      const reply = !copy && !url && message.type === "rakazo-page:reply" && onReply;
      if (!copy && !url && !reply) return;
      usedGesture.current = gesture;
      if (copy) {
        void writeClipboard(copy.text).then((ok) => answer(pageCopyResult(copy.id, ok)));
        return;
      }
      // Leaving spends the click, which a new window needs. A dialog that asks first waits itself.
      if (url) open(url);
      const left = handOver(answer);
      if (reply) void left.then(() => reply(message.text));
    },
    [
      interactive,
      lists,
      onAsk,
      onHeight,
      onReply,
      onRunRoutine,
      onSaveState,
      onComment,
      onSections,
      onSource,
      open,
      scrollablePreview,
    ],
  );
  return (
    <>
      <div
        ref={box}
        style={drawnAt}
        className={`h-full ${interactive ? "print:mx-auto print:h-(--page-height) print:w-(--page-width)" : ""}`}
      >
        <SandboxedHtmlViewer
          html={document}
          title={title}
          className="bg-transparent"
          previewScrollTop={previewScrollTop}
          onFrameMessage={receive}
          onEscape={interactive ? onEscape : undefined}
          screen={interactive}
        />
      </div>
      {interactive && desktopBridge() ? <FullscreenNotice page={box} /> : null}
      {dialog}
    </>
  );
}
