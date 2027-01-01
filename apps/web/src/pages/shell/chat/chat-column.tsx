import type { ReactNode, RefObject } from "react";
import { createContext, useRef, useState } from "react";
import { LazyCallReturnBar } from "../../../components/call/LazyCallCard";
import type { CartComposer } from "../../../lib/composer/cart-composer";
import { CartComposerContext } from "../../../lib/composer/cart-composer";
import { AttachmentPlaybackPausedContext } from "../../../lib/pages/attachment-playback-context";
import type { ChatTarget } from "../../../lib/query/query";
import { FileDropZoneContext } from "../composer/use-composer-file-drop";
import type { PointAsk } from "../point-ask/use-point-ask";
import { ChatCartProvider } from "./chat-cart";
import { ChatFindBar } from "./chat-find-bar";
import { MessagePinsProvider } from "./message-pins";

/** True while the in-chat Find bar is open so the transcript mounts every loaded row for DOM search. */
export const ChatFindOpenContext = createContext(false);

/** The open chat's column beside the sidebar: its floating header, find bar, body and composer. */
export function ChatColumn({
  drawerOpen,
  covered,
  besideComputer,
  findOpen,
  findInputRef,
  onCloseFind,
  header,
  banner,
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
  /** Raised over the fullscreen computer, in the room its overlay leaves. */
  besideComputer: boolean;
  findOpen: boolean;
  findInputRef: RefObject<HTMLInputElement | null>;
  onCloseFind: () => void;
  header: ReactNode;
  /** A slim strip over the whole chat, such as the paused Space's notice. */
  banner?: ReactNode;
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
      data-beside-computer={besideComputer || undefined}
      aria-hidden={drawerOpen || undefined}
      inert={drawerOpen || covered}
      className={`isolate flex min-w-0 flex-col bg-background ${
        besideComputer
          ? "absolute inset-y-0 start-0 z-40 w-80 border-e border-sidebar-border lg:w-96"
          : "relative flex-1"
      }`}
    >
      {banner}
      {/* Inside main so the composer and its menus stay above it. */}
      {!drawerOpen ? (
        <div
          data-testid="mobile-sidebar-swipe-edge"
          aria-hidden="true"
          className="absolute bottom-20 start-0 top-16 z-20 w-8 touch-none md:hidden"
        />
      ) : null}
      <LazyCallReturnBar />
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
          className="header-fade h-(--chat-top-clearance) pointer-events-none absolute inset-x-0 top-0 z-[5] print:hidden"
        />
        {findOpen ? (
          <div className="absolute end-3 top-14 z-20">
            <ChatFindBar scope={chatColumnRef} inputRef={findInputRef} onClose={onCloseFind} />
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
              <ChatFindOpenContext value={findOpen}>{children}</ChatFindOpenContext>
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
