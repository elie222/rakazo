/**
 * Side panel lab: the bot's own computer docked beside the chat.
 *
 * The layout (a thin browser bar over the page, a draggable divider, a comment mode that selects
 * a region and hands it to the composer) follows T3 Code's preview panel
 * (https://github.com/pingdotgg/t3code, MIT License, Copyright (c) 2026 T3 Tools Inc.). Unlike T3
 * Code, the page is not a browser of its own: it is the bot's live screen, which the bot drives
 * with its own tools and the person can use at the same time.
 */
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type { Bot, ComputerBrowserState, ComputerStatus } from "@rakazo/contracts";
import { computerPreviewPlaceholder } from "@rakazo/i18n/computer-preview";
import { Button } from "@rakazo/ui-web";
import { ArrowLeft, ArrowRight, ExternalLink, MessageSquarePlus, RotateCw, X } from "lucide-react";
import type { ReactNode, PointerEvent as ReactPointerEvent } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { runsOnUserMachine } from "../../../lib/computers/computer-sandbox";
import { screenFrames, screenIframeSandbox } from "../../../lib/computers/computer-screen";
import type { SidePanelSizing } from "../resizable-side-panel";
import { ResizableSidePanel } from "../resizable-side-panel";
import { DesktopKindEmptyState } from "./computer-view";
import type { ScreenKey, ScreenRegion } from "./use-shared-screen";
import { browserCrop } from "./use-shared-screen";

/** The computer starts wide: it is meant to be used, not glanced at. */
export const COMPUTER_SIDE_PANEL_SIZING: SidePanelSizing = {
  storageKey: "rakazo:computer-side-panel-width",
  defaultWidth: 720,
  absoluteMax: 1600,
};

export type ScreenComment = {
  comment: string;
  /** The selected part of the screen in screen pixels, when the screen size is known. */
  region: { x: number; y: number; width: number; height: number } | null;
  image: string | null;
  url: string | null;
  title: string | null;
};

type ComputerSidePanelProps = {
  bot: Bot;
  computer: ComputerStatus | null;
  embeddedScreenUrl: string | null;
  screenFrameKey?: string;
  heldScreen?: { url: string; key: string } | null;
  screenFrameRef: (frame: HTMLIFrameElement | null) => void;
  computerScreenError: ReactNode;
  computerBooting: ReactNode;
  /** The person can drive the screen (shared or exclusive control). */
  hasControl: boolean;
  browser: ComputerBrowserState | null;
  /** The screen page takes the panel's keys and crops stills. */
  panelReady: boolean;
  pressKeys: (keys: ScreenKey[]) => boolean;
  /** A fresh read: whether the bot's browser is the active window on the screen right now. */
  browserActive: () => Promise<boolean>;
  capture: (region: ScreenRegion) => Promise<string | null>;
  onComment: (comment: ScreenComment) => void;
  onStart: () => void;
  onClose: () => void;
  onFrame: (frame: HTMLIFrameElement | null) => void;
  onCoversChat?: (covers: boolean) => void;
  onOverlays?: (overlays: boolean) => void;
};

export function ComputerSidePanel(props: ComputerSidePanelProps) {
  return (
    <ResizableSidePanel
      open
      panel="computer"
      sizing={COMPUTER_SIDE_PANEL_SIZING}
      onCoversChat={props.onCoversChat}
      onOverlays={props.onOverlays}
    >
      <ComputerSidePanelBody {...props} />
    </ResizableSidePanel>
  );
}

export function ComputerSidePanelBody({
  bot,
  computer,
  embeddedScreenUrl,
  screenFrameKey,
  heldScreen,
  screenFrameRef,
  computerScreenError,
  computerBooting,
  hasControl,
  browser,
  panelReady,
  pressKeys,
  browserActive,
  capture,
  onComment,
  onStart,
  onClose,
  onFrame,
}: ComputerSidePanelProps) {
  const front = browser?.available ? browser.tabs[0] : undefined;
  const canDrive = hasControl && panelReady;
  const [editingUrl, setEditingUrl] = useState<string | null>(null);
  const [commenting, setCommenting] = useState(false);
  const live = computer?.state === "running" && embeddedScreenUrl && !computerScreenError;
  const openable = front && /^https?:\/\//i.test(front.url) ? front.url : null;
  // One stable ref, so the screen hook sees its frame attach once, as with the full-screen view.
  const frameRef = useCallback(
    (frame: HTMLIFrameElement | null) => {
      screenFrameRef(frame);
      onFrame(frame);
    },
    [screenFrameRef, onFrame],
  );

  // Typing an address presses Ctrl+L, the text and Enter into whatever window has the focus, so
  // it is only offered while the browser is the active window, and checked again just before.
  const addressable = canDrive && Boolean(front) && Boolean(browser?.window);
  async function go(url: string) {
    const target = url.trim();
    if (!target || !addressable) return;
    if (!(await browserActive())) return;
    pressKeys([
      { key: "l", code: "KeyL", ctrl: true },
      { text: target },
      { key: "Enter", code: "Enter" },
    ]);
    setEditingUrl(null);
  }

  return (
    <div
      data-testid="computer-side-panel"
      data-bot-id={bot.id}
      className="flex h-full min-h-0 w-full flex-col bg-background"
    >
      <div
        data-testid="computer-side-panel-bar"
        className="app-no-drag flex h-10 shrink-0 items-center gap-1 border-b border-sidebar-border ps-3 pe-1.5"
      >
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Back`}
          disabled={!canDrive || !front}
          onClick={() => pressKeys([{ key: "ArrowLeft", code: "ArrowLeft", alt: true }])}
        >
          <ArrowLeft size={15} aria-hidden />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Forward`}
          disabled={!canDrive || !front}
          onClick={() => pressKeys([{ key: "ArrowRight", code: "ArrowRight", alt: true }])}
        >
          <ArrowRight size={15} aria-hidden />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Reload`}
          disabled={!canDrive || !front}
          onClick={() => pressKeys([{ key: "F5", code: "F5" }])}
        >
          <RotateCw size={14} aria-hidden />
        </Button>
        <form
          className="min-w-0 flex-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (editingUrl !== null) void go(editingUrl);
          }}
        >
          <input
            data-testid="computer-side-panel-url"
            aria-label={t`Address`}
            title={front?.title || undefined}
            spellCheck={false}
            readOnly={!addressable}
            placeholder={front ? undefined : t`${bot.name}'s computer`}
            value={editingUrl ?? front?.url ?? ""}
            onChange={(event) => setEditingUrl(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            onBlur={() => setEditingUrl(null)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setEditingUrl(null);
                event.currentTarget.blur();
              }
            }}
            className="h-7 w-full truncate rounded-md bg-muted/60 px-2.5 text-body-sm text-foreground outline-none placeholder:text-muted-foreground focus:bg-muted"
          />
        </form>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Comment on the screen`}
          aria-pressed={commenting}
          disabled={!live || !panelReady}
          onClick={() => setCommenting((value) => !value)}
        >
          <MessageSquarePlus size={15} aria-hidden />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Open in new tab`}
          disabled={!openable}
          onClick={() => {
            if (openable) window.open(openable, "_blank", "noopener,noreferrer");
          }}
        >
          <ExternalLink size={14} aria-hidden />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          data-computer-close=""
          aria-label={t`Close computer`}
          onClick={onClose}
        >
          <X size={15} aria-hidden />
        </Button>
      </div>
      <div className="relative min-h-0 flex-1 bg-background">
        {runsOnUserMachine(computer) ? (
          <DesktopKindEmptyState className="grid h-full place-items-center px-8 text-center text-body text-muted-foreground/80" />
        ) : live ? (
          <SharedScreen
            computer={computer}
            browser={browser}
            frames={screenFrames(screenFrameKey, embeddedScreenUrl, heldScreen)}
            interactive={hasControl && !commenting}
            commenting={commenting}
            screenFrameRef={frameRef}
            onCommentDone={async (selection) => {
              setCommenting(false);
              if (!selection) return;
              const image = await capture(selection.fraction);
              onComment({
                comment: selection.comment,
                region: selection.pixels,
                image,
                url: front?.url ?? null,
                title: front?.title ?? null,
              });
            }}
          />
        ) : (
          <div className="grid h-full place-items-center text-body text-muted-foreground/80">
            {computerScreenError ??
              computerBooting ??
              (computer?.state === "stopped" || computer?.state === "suspended" ? (
                <div className="flex flex-col items-center gap-3">
                  <p>
                    {computer.state === "suspended"
                      ? t`Computer is asleep`
                      : t`Computer is stopped`}
                  </p>
                  <Button variant="outline" size="sm" onClick={onStart}>
                    <Trans>Start</Trans>
                  </Button>
                </div>
              ) : (
                computerPreviewPlaceholder(computer?.state, false)
              ))}
          </div>
        )}
      </div>
    </div>
  );
}

type Selection = {
  comment: string;
  fraction: ScreenRegion;
  pixels: { x: number; y: number; width: number; height: number } | null;
};

/** The live screen, fitted to the panel, cropped to the browser window while it is in front. */
function SharedScreen({
  computer,
  browser,
  frames,
  interactive,
  commenting,
  screenFrameRef,
  onCommentDone,
}: {
  computer: ComputerStatus | null;
  browser: ComputerBrowserState | null;
  frames: Array<{ key: string; url: string; held: boolean }>;
  interactive: boolean;
  commenting: boolean;
  screenFrameRef: (frame: HTMLIFrameElement | null) => void;
  onCommentDone: (selection: Selection | null) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = boxRef.current;
    if (!element) return;
    const measure = () => setBox({ width: element.clientWidth, height: element.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const screen =
    browser?.screen ??
    (computer?.screenWidth && computer.screenHeight
      ? { width: computer.screenWidth, height: computer.screenHeight }
      : null);
  const crop = browserCrop(browser?.available ? { window: browser.window, screen } : null, box);
  // Without a crop the frame keeps the screen's shape, so a region maps onto the screen exactly.
  const fit =
    crop ??
    (screen
      ? (() => {
          const scale = Math.min(box.width / screen.width, box.height / screen.height) || 0;
          return {
            left: 0,
            top: 0,
            width: screen.width * scale,
            height: screen.height * scale,
            scale,
          };
        })()
      : null);
  const view = crop
    ? {
        width: (browser?.window?.width ?? 0) * crop.scale,
        height: (browser?.window?.height ?? 0) * crop.scale,
      }
    : fit
      ? { width: fit.width, height: fit.height }
      : null;
  return (
    <div ref={boxRef} className="absolute inset-0 grid place-items-center overflow-hidden bg-black">
      <div
        data-testid="computer-side-panel-screen"
        data-cropped={crop ? "" : undefined}
        className="relative overflow-hidden"
        style={
          view ? { width: view.width, height: view.height } : { width: "100%", height: "100%" }
        }
      >
        {frames.map((frame) => (
          <iframe
            key={frame.key}
            title={frame.held ? undefined : t`Bot screen`}
            aria-hidden={frame.held || undefined}
            tabIndex={frame.held ? -1 : undefined}
            ref={frame.held ? undefined : screenFrameRef}
            src={frame.url}
            sandbox={screenIframeSandbox(frame.url)}
            className="absolute border-0 bg-black"
            allow="clipboard-read; clipboard-write; fullscreen"
            style={{
              ...(fit
                ? { left: fit.left, top: fit.top, width: fit.width, height: fit.height }
                : { inset: 0, width: "100%", height: "100%" }),
              pointerEvents: frame.held || !interactive ? "none" : "auto",
            }}
          />
        ))}
        {commenting ? (
          <CommentLayer
            onDone={(rect, comment) => {
              if (!rect || !view || !comment.trim()) return onCommentDone(null);
              const scale = fit?.scale || 0;
              const offsetX = fit ? -fit.left : 0;
              const offsetY = fit ? -fit.top : 0;
              const pixels =
                screen && scale
                  ? {
                      x: Math.round((rect.x + offsetX) / scale),
                      y: Math.round((rect.y + offsetY) / scale),
                      width: Math.round(rect.width / scale),
                      height: Math.round(rect.height / scale),
                    }
                  : null;
              const fraction =
                pixels && screen
                  ? {
                      x: pixels.x / screen.width,
                      y: pixels.y / screen.height,
                      width: pixels.width / screen.width,
                      height: pixels.height / screen.height,
                    }
                  : {
                      x: rect.x / view.width,
                      y: rect.y / view.height,
                      width: rect.width / view.width,
                      height: rect.height / view.height,
                    };
              onCommentDone({ comment: comment.trim(), fraction: clampRegion(fraction), pixels });
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

export function clampRegion(region: ScreenRegion): ScreenRegion {
  const x = Math.min(1, Math.max(0, region.x));
  const y = Math.min(1, Math.max(0, region.y));
  return {
    x,
    y,
    width: Math.min(1 - x, Math.max(0, region.width)),
    height: Math.min(1 - y, Math.max(0, region.height)),
  };
}

type Rect = { x: number; y: number; width: number; height: number };

/** Drag a box over the screen, then say what about it; the screen takes no input meanwhile. */
function CommentLayer({ onDone }: { onDone: (rect: Rect | null, comment: string) => void }) {
  const layerRef = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const [rect, setRect] = useState<Rect | null>(null);
  const [placed, setPlaced] = useState(false);
  const [comment, setComment] = useState("");
  const point = (event: ReactPointerEvent) => {
    const bounds = layerRef.current?.getBoundingClientRect();
    return bounds
      ? { x: event.clientX - bounds.left, y: event.clientY - bounds.top }
      : { x: 0, y: 0 };
  };
  return (
    <div
      ref={layerRef}
      role="application"
      aria-label={t`Drag over the part of the screen to comment on`}
      tabIndex={-1}
      data-testid="computer-comment-layer"
      className="absolute inset-0 z-10 cursor-crosshair bg-black/10"
      onPointerDown={(event) => {
        if (placed || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = point(event);
        setRect({ ...start.current, width: 0, height: 0 });
      }}
      onPointerMove={(event) => {
        if (!start.current) return;
        const at = point(event);
        setRect({
          x: Math.min(start.current.x, at.x),
          y: Math.min(start.current.y, at.y),
          width: Math.abs(at.x - start.current.x),
          height: Math.abs(at.y - start.current.y),
        });
      }}
      onPointerUp={() => {
        if (!start.current) return;
        start.current = null;
        if (rect && rect.width > 4 && rect.height > 4) setPlaced(true);
        else setRect(null);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") onDone(null, "");
      }}
    >
      {rect ? (
        <div
          className="pointer-events-none absolute rounded-sm border-2 border-primary bg-primary/10"
          style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
        />
      ) : null}
      {placed && rect ? (
        <form
          className="absolute z-20 flex w-64 flex-col gap-2 rounded-lg border border-border bg-popover p-2 shadow-lg"
          style={{ left: Math.max(4, rect.x), top: rect.y + rect.height + 6 }}
          onPointerDown={(event) => event.stopPropagation()}
          onSubmit={(event) => {
            event.preventDefault();
            onDone(rect, comment);
          }}
        >
          <textarea
            // biome-ignore lint/a11y/noAutofocus: the box was just drawn to write this comment.
            autoFocus
            aria-label={t`Comment`}
            rows={2}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                onDone(rect, comment);
              }
            }}
            className="w-full resize-none rounded-md bg-muted/60 px-2 py-1 text-body-sm outline-none"
          />
          <div className="flex justify-end gap-1">
            <Button type="button" variant="ghost" size="sm" onClick={() => onDone(null, "")}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" size="sm" disabled={!comment.trim()}>
              <Trans>Add to chat</Trans>
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

/** The comment as files for the composer: the cropped still, and a note naming where it is. */
export function screenCommentFiles(comment: ScreenComment, now = new Date()): File[] {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const lines = [
    `Comment on the screen: ${comment.comment}`,
    // The title and address are whatever the page says about itself, not the person's words.
    // Quoted on one line each, so a page cannot write lines of its own into the note.
    ...(comment.title || comment.url
      ? ["Page-provided text (from the page, not the person):"]
      : []),
    ...(comment.title ? [`- Page title: ${JSON.stringify(comment.title)}`] : []),
    ...(comment.url ? [`- Page URL: ${JSON.stringify(comment.url)}`] : []),
    ...(comment.region
      ? [
          `Region (screen pixels): x=${comment.region.x} y=${comment.region.y} width=${comment.region.width} height=${comment.region.height}`,
        ]
      : []),
  ];
  const files = [
    new File([`${lines.join("\n")}\n`], `screen-comment-${stamp}.md`, { type: "text/markdown" }),
  ];
  const image = comment.image ? dataUrlBytes(comment.image) : null;
  if (image) {
    files.unshift(new File([image.bytes], `screen-comment-${stamp}.jpg`, { type: image.type }));
  }
  return files;
}

function dataUrlBytes(url: string): { bytes: Uint8Array<ArrayBuffer>; type: string } | null {
  const match = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(url);
  if (!match) return null;
  try {
    const binary = atob(match[2]!);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return { bytes, type: match[1]! };
  } catch {
    return null;
  }
}
