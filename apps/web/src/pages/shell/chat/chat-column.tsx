import type { ReactNode, RefObject } from "react";
import { useRef, useState } from "react";
import { CallReturnBar } from "../../../components/call/CallCard";
import type { CartComposer } from "../../../lib/composer/cart-composer";
import { CartComposerContext } from "../../../lib/composer/cart-composer";
import { AttachmentPlaybackPausedContext } from "../../../lib/pages/attachment-playback-context";
import { desktopBridge } from "../../../lib/platform/desktop";
import type { ChatTarget } from "../../../lib/query/query";
import { FileDropZoneContext } from "../composer/use-composer-file-drop";
import type { PointAsk } from "../point-ask/use-point-ask";
import { ChatCartProvider } from "./chat-cart";
import { ChatFindOverlay } from "./chat-find-overlay";
import { SearchClosedHandoffs } from "./handoff-search";
import { MessagePinsProvider } from "./message-pins";
import "./chat-top-fade.css";

/** The open chat's column beside the sidebar: its floating header, find bar, body and composer. */
export function ChatColumn({
  drawerOpen,
  covered,
  findOpen,
  findInputRef,
  onCloseFind,
  header,
  pinTarget,
  cartThreadId,
  onJumpToMessage,
  children,
  composer,
  pointAsk,
}: {
  /** The phone drawer is open over the chat. */
  drawerOpen: boolean;
  /** A side panel covers the chat. */
  covered: boolean;
  findOpen: boolean;
  findInputRef: RefObject<HTMLInputElement | null>;
  onCloseFind: () => void;
  header: ReactNode;
  pinTarget?: ChatTarget;
  cartThreadId?: string;
  onJumpToMessage?: (messageId: string) => void;
  children: ReactNode;
  composer: ReactNode;
  pointAsk?: PointAsk | null;
}) {
  const chatColumnRef = useRef<HTMLDivElement>(null);
  const cartComposer = useRef<CartComposer | null>(null);
  const [dropZone, setDropZone] = useState<HTMLElement | null>(null);
  const [searching, setSearching] = useState(false);
  if (searching && (!findOpen || pointAsk)) setSearching(false);
  if (pointAsk)
    return pointAsk.Column ? (
      <pointAsk.Column
        pointAsk={pointAsk}
        pinTarget={pinTarget}
        onJump={onJumpToMessage}
        composer={composer}
      >
        {children}
      </pointAsk.Column>
    ) : null;
  return (
    // Keep the composer's z-index inside the chat so phone overlays like the side panel cover it.
    <main
      ref={setDropZone}
      data-space-switch="main"
      aria-hidden={drawerOpen || undefined}
      inert={drawerOpen || covered}
      className="relative isolate flex min-w-0 flex-1 flex-col bg-background"
    >
      {/* Inside main so the composer and its menus stay above it. */}
      {!drawerOpen ? (
        <div
          data-testid="mobile-sidebar-swipe-edge"
          aria-hidden="true"
          className="absolute bottom-20 start-0 top-16 z-20 w-8 touch-none md:hidden"
        />
      ) : null}
      <CallReturnBar />
      {/* The header floats so the transcript scrolls under its buttons. */}
      <div
        ref={chatColumnRef}
        data-finding={findOpen || undefined}
        className="relative flex min-h-0 flex-1 flex-col"
      >
        {/* Only the pills take input; the gaps pass clicks and scrolling to the transcript. */}
        <div aria-hidden="true" className="app-drag absolute inset-x-0 top-0 z-10 h-3" />
        {/* Fades the transcript where it scrolls under the header; its height is the transcript's top clearance. */}
        <div
          aria-hidden="true"
          data-testid="chat-top-fade"
          className="chat-top-fade pointer-events-none absolute inset-x-0 top-0 z-[5] print:hidden"
        />
        {findOpen ? (
          <div className="absolute end-3 top-14 z-20">
            <ChatFindOverlay
              scope={chatColumnRef}
              inputRef={findInputRef}
              onClose={onCloseFind}
              onSearchingChange={setSearching}
            />
          </div>
        ) : null}
        <MessagePinsProvider target={pinTarget} onJump={onJumpToMessage}>
          <ChatCartProvider
            key={cartThreadId}
            target={pinTarget}
            threadId={cartThreadId}
            composer={cartComposer}
          >
            {header}
            <AttachmentPlaybackPausedContext value={drawerOpen || covered}>
              <SearchClosedHandoffs
                value={searching || (!desktopBridge() && "onbeforematch" in document && "browser")}
              >
                {children}
              </SearchClosedHandoffs>
            </AttachmentPlaybackPausedContext>
          </ChatCartProvider>
        </MessagePinsProvider>
      </div>
      <CartComposerContext value={cartComposer}>
        <FileDropZoneContext value={dropZone}>{composer}</FileDropZoneContext>
      </CartComposerContext>
    </main>
  );
}
