import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { ComputerReleaseReason } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@rakazo/ui-web";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleHelp,
  Ellipsis,
  Keyboard,
  Maximize,
  MoveVertical,
  Touchpad,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { CSSProperties, ReactNode, PointerEvent as ReactPointerEvent } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Notice } from "../../../components/Notice";
import {
  clampHandlePosition,
  controlColumnHiddenPreference,
  controlHandlePositionPreference,
} from "../../../lib/computers/control-column";
import { ComputerReleaseActions } from "./computer-release-actions";

/** What a row in the More panel needs: its size, and how to close or reopen the panel. */
export type ComputerMorePanel = {
  rowSize: "sm" | "xl";
  close: () => void;
  reopen: () => void;
};

const ROW = "w-full justify-start";

/** Its content stays mounted while closed, so Teach keeps its state. */
export function ComputerMoreMenu({
  touch,
  triggerSize,
  triggerClassName,
  side = "bottom",
  align = "end",
  onClosed,
  onOpenChange,
  children,
}: {
  touch: boolean;
  /** A smaller button, for the phone's bar or rail. The rows stay finger-sized. */
  triggerSize?: "icon-sm" | "icon-lg";
  triggerClassName?: string;
  /** Where the panel opens: below the button, or to its left from a rail on the right. */
  side?: "bottom" | "left";
  align?: "start" | "end";
  onClosed?: () => void;
  onOpenChange?: (open: boolean) => void;
  children: (panel: ComputerMorePanel) => ReactNode;
}) {
  const [open, setOpenState] = useState(false);
  const reportOpen = useRef(onOpenChange);
  reportOpen.current = onOpenChange;
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };
  // A menu removed while open, such as when teaching starts, is closed as far as its owner knows.
  useEffect(() => () => reportOpen.current?.(false), []);
  const change = (next: boolean) => {
    setOpen(next);
    if (!next) onClosed?.();
  };
  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger
        aria-label={t`More`}
        render={
          <Button
            variant="ghost"
            size={triggerSize ?? (touch ? "icon-xl" : "icon-sm")}
            className={triggerClassName}
          />
        }
      >
        <Ellipsis size={16} strokeWidth={1.8} />
      </PopoverTrigger>
      <PopoverContent
        keepMounted
        finalFocus={!onClosed}
        side={side}
        align={align}
        sideOffset={8}
        // A landscape phone has less height than the rows need, so the panel scrolls itself.
        className="max-h-(--available-height) w-56 touch-pan-y gap-1 overflow-y-auto overscroll-contain"
      >
        {children({
          rowSize: touch ? "xl" : "sm",
          close: () => change(false),
          reopen: () => setOpen(true),
        })}
      </PopoverContent>
    </Popover>
  );
}

export function ComputerStopRow({
  panel,
  disabled,
  onStop,
}: {
  panel: ComputerMorePanel;
  disabled: boolean;
  onStop: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size={panel.rowSize}
      className={ROW}
      aria-label={t`Stop`}
      data-testid="computer-overlay-stop"
      disabled={disabled}
      onClick={() => {
        onStop();
        panel.close();
      }}
    >
      <Trans>Stop</Trans>
    </Button>
  );
}

/** The floating controls over the full-page screen. Hide leaves one handle. */
export function ComputerControlBar({
  touch,
  takeoverRequested,
  shared,
  error,
  runActive,
  stopDisabled,
  onRelease,
  onStopRun,
  onClose,
  onFocusScreen,
  moreRows,
}: {
  touch: boolean;
  takeoverRequested: boolean;
  shared: boolean;
  error: string | null;
  runActive: boolean;
  stopDisabled: boolean;
  onRelease: (reason?: ComputerReleaseReason) => Promise<void>;
  onStopRun: () => void;
  onClose: () => void;
  onFocusScreen: () => void;
  /** Teach, which owns its state. */
  moreRows: (panel: ComputerMorePanel) => ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const setBarCollapsed = (next: boolean) => {
    setCollapsed(next);
    onFocusScreen();
  };
  const release = (reason?: ComputerReleaseReason) => {
    const released = onRelease(reason);
    onFocusScreen();
    return released;
  };
  return (
    <div
      data-testid="computer-control-bar"
      className="app-no-drag pointer-events-none absolute inset-x-0 top-2 z-40 flex touch-none flex-col items-center gap-1.5 px-2"
    >
      {collapsed ? (
        <Button
          type="button"
          variant="floating"
          size={touch ? "icon-xl" : "icon"}
          className="pointer-events-auto"
          aria-label={t`Show controls`}
          onClick={() => setBarCollapsed(false)}
        >
          <ChevronDown size={16} strokeWidth={1.8} />
        </Button>
      ) : null}
      {/* Hidden rather than removed, so Teach in More keeps its state. */}
      <div
        hidden={collapsed}
        className={`pointer-events-auto max-w-full items-center gap-1 rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-md ${collapsed ? "hidden" : "flex"}`}
      >
        <ComputerReleaseActions
          takeoverRequested={takeoverRequested}
          size={touch ? "xl" : "sm"}
          onRelease={release}
        />
        <ComputerMoreMenu touch={touch} onClosed={onFocusScreen}>
          {(panel) => (
            <>
              {runActive ? (
                <ComputerStopRow panel={panel} disabled={stopDisabled} onStop={onStopRun} />
              ) : null}
              {moreRows(panel)}
              <Button
                type="button"
                variant="ghost"
                size={panel.rowSize}
                className={ROW}
                data-computer-close=""
                aria-label={t`Close computer`}
                onClick={() => onClose()}
              >
                <X size={16} strokeWidth={1.8} />
                <Trans>Close computer</Trans>
              </Button>
            </>
          )}
        </ComputerMoreMenu>
        <Button
          type="button"
          variant="ghost"
          size={touch ? "icon-xl" : "icon-sm"}
          aria-label={t`Hide controls`}
          onClick={() => setBarCollapsed(true)}
        >
          <ChevronUp size={16} strokeWidth={1.8} />
        </Button>
      </div>
      {shared && !collapsed ? (
        <span
          data-testid="computer-shared-browser"
          className="max-w-full rounded-md bg-popover px-2.5 py-1 text-center text-body-sm text-muted-foreground shadow-sm"
        >
          <Trans>Sites you sign in to stay signed in for everyone in this space</Trans>
        </span>
      ) : null}
      {error && !collapsed ? (
        <div className="pointer-events-auto max-w-full rounded-lg bg-popover shadow-sm">
          <Notice tone="error">{error}</Notice>
        </div>
      ) : null}
    </div>
  );
}

/** Height of the thin bar over a phone's screen, and width of its rail in landscape, in CSS px. */
export const CONTROL_STRIP_SIZE_PX = 48;

// The bar's background is the screen page's, light or dark whatever the app's theme is. The app's
// own buttons sit in a dark-theme area, so they are dark with bright text in either theme, stay
// readable, and look apart from the buttons that control the computer.
// The bar's buttons look 28 px tall, but a finger anywhere in the bar's height reaches them. The
// rail's are 36 px on a 44 px pitch, and a finger anywhere in that cell across the rail reaches them.
const STRIP_HIT_AREA = {
  top: "relative after:absolute after:inset-x-0 after:-inset-y-2.5 after:content-['']",
  right: "relative after:absolute after:-inset-x-1.5 after:-inset-y-1 after:content-['']",
};
const STRIP_COLORS =
  "border-input bg-background text-foreground shadow-sm hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground";
// Shown over the top of the screen, so the shared sign-in note goes after a while.
const STRIP_NOTICE_MS = 8000;

/**
 * What the app's own controls take, for the screen page to fill the rest: on the bar, how much of
 * its row they take at each end; on the rail, its width and how far down they reach. The column
 * with a mouse (`desktop`) also says how far up from its foot Hide controls reaches, and while it
 * is hidden (`hidden`) that it takes no room at all.
 */
export type ControlStripSpace =
  | { side: "top"; left: number; right: number; height: number }
  | {
      side: "right";
      width: number;
      top: number;
      bottom?: number;
      desktop?: true;
      hidden?: true;
    };

/**
 * The screen page's buttons that can move into More when its bar has no room, in the order More
 * lists them on a phone. Keys and zoom move only from the column with a mouse.
 */
export const SCREEN_BUTTONS = [
  "scroll",
  "help",
  "fit",
  "touch",
  "keys",
  "zoom-in",
  "zoom-out",
] as const;
export type ScreenButton = (typeof SCREEN_BUTTONS)[number];

/** More lists them as the column with a mouse does, top down. */
const COLUMN_ROWS: readonly ScreenButton[] = [
  "zoom-in",
  "fit",
  "zoom-out",
  "keys",
  "scroll",
  "touch",
  "help",
];

/**
 * Which of the screen's buttons are in More, which of those are on, and how many columns the
 * screen page's rail takes for the rest.
 */
export type MovedScreenButtons = {
  buttons: ScreenButton[];
  pressed: ScreenButton[];
  columns: number;
};

const SCREEN_BUTTON_ICONS = {
  scroll: MoveVertical,
  help: CircleHelp,
  fit: Maximize,
  touch: Touchpad,
  keys: Keyboard,
  "zoom-in": ZoomIn,
  "zoom-out": ZoomOut,
} as const;

// They move the view, which direct touch holds still, and have no on or off.
const VIEW_BUTTONS: readonly ScreenButton[] = ["fit", "zoom-in", "zoom-out"];

function ScreenButtonRow({
  button,
  panel,
  pressed,
  zoomable,
  onPress,
}: {
  button: ScreenButton;
  panel: ComputerMorePanel;
  pressed: boolean;
  zoomable: boolean;
  onPress: (button: ScreenButton) => void;
}) {
  // Named as the screen's own buttons are.
  const label = {
    scroll: t`Scroll settings`,
    help: t`Gesture help`,
    fit: t`Fit to screen`,
    touch: t`Use trackpad`,
    keys: t`Keys`,
    "zoom-in": t`Zoom in`,
    "zoom-out": t`Zoom out`,
  }[button];
  const Icon = SCREEN_BUTTON_ICONS[button];
  const moves = VIEW_BUTTONS.includes(button);
  return (
    <Button
      type="button"
      variant="ghost"
      size={panel.rowSize}
      className={ROW}
      aria-label={label}
      aria-pressed={moves ? undefined : pressed}
      // Fit moves the view, which direct touch holds still, as it does the zoom rows.
      disabled={moves && !zoomable}
      onClick={() => {
        onPress(button);
        // Zoom leaves More open, so a few clicks zoom further.
        if (button !== "zoom-in" && button !== "zoom-out") panel.close();
      }}
    >
      <Icon size={16} strokeWidth={1.8} />
      {label}
      {pressed ? <Check size={16} strokeWidth={1.8} className="ml-auto" /> : null}
    </Button>
  );
}

/**
 * The thin bar on a phone: Exit control on the left and More on the right. The screen page draws
 * its own buttons between them, in the same row, and starts the screen below the bar. Zoom in and
 * out live in More, which leaves the row room for the buttons used most. In landscape it is a rail
 * on the right instead, so the screen keeps the full height: the same controls top down, then the
 * screen page's buttons under them. The screen page's buttons with no room there are rows in More.
 *
 * With a mouse (`desktop`) it is always the rail, as a dark column beside the screen: More's rows
 * are small, zoom in and out are the screen page's buttons in the column, and Hide controls at its
 * foot leaves one handle on the right edge, which can be dragged up and down it.
 */
export function ComputerControlStrip({
  side,
  desktop = false,
  takeoverRequested,
  shared,
  error,
  runActive,
  stopDisabled,
  zoomable,
  moved,
  onRelease,
  onStopRun,
  onClose,
  onFocusScreen,
  onZoom,
  onScreenButton,
  onMoreOpenChange,
  moreRows,
  onSpace,
}: {
  /** The bar along the top, or the rail along the right in landscape. */
  side: ControlStripSpace["side"];
  /** The column for a mouse, rather than a phone's bar or rail. */
  desktop?: boolean;
  takeoverRequested: boolean;
  shared: boolean;
  error: string | null;
  runActive: boolean;
  stopDisabled: boolean;
  /** False while the screen cannot zoom, as in direct touch. */
  zoomable: boolean;
  /** The screen page's buttons its bar has no room for. */
  moved: MovedScreenButtons;
  onRelease: (reason?: ComputerReleaseReason) => Promise<void>;
  onStopRun: () => void;
  onClose: () => void;
  onFocusScreen: () => void;
  onZoom: (direction: "in" | "out") => void;
  /** Does what a moved button does on the screen page. */
  onScreenButton: (button: ScreenButton) => void;
  onMoreOpenChange: (open: boolean) => void;
  moreRows: (panel: ComputerMorePanel) => ReactNode;
  onSpace: (space: ControlStripSpace) => void;
}) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const leftRef = useRef<HTMLDivElement | null>(null);
  const rightRef = useRef<HTMLDivElement | null>(null);
  const footRef = useRef<HTMLDivElement | null>(null);
  const reportSpace = useRef(onSpace);
  reportSpace.current = onSpace;
  const rail = desktop || side === "right";
  const hiddenKept = controlColumnHiddenPreference.use();
  const hidden = desktop && hiddenKept;
  // Measured again, and watched afresh, when the phone turns or the column hides or comes back.
  useLayoutEffect(() => {
    const measure = () => {
      if (hidden) {
        reportSpace.current({
          side: "right",
          width: 0,
          top: 0,
          bottom: 0,
          desktop: true,
          hidden: true,
        });
        return;
      }
      const strip = stripRef.current?.getBoundingClientRect();
      const row = rowRef.current?.getBoundingClientRect();
      const left = leftRef.current?.getBoundingClientRect();
      const right = rightRef.current?.getBoundingClientRect();
      const foot = footRef.current?.getBoundingClientRect();
      if (!strip || !row || !left || !right) return;
      const top = Math.ceil(row.bottom - strip.top);
      reportSpace.current(
        desktop && foot
          ? {
              side: "right",
              width: CONTROL_STRIP_SIZE_PX,
              top,
              bottom: Math.ceil(strip.bottom - foot.top),
              desktop: true,
            }
          : rail
            ? { side: "right", width: CONTROL_STRIP_SIZE_PX, top }
            : {
                side: "top",
                left: Math.ceil(left.right - strip.left),
                right: Math.ceil(strip.right - right.left),
                height: CONTROL_STRIP_SIZE_PX,
              },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const element of [
      stripRef.current,
      rowRef.current,
      leftRef.current,
      rightRef.current,
      footRef.current,
    ]) {
      if (element) observer.observe(element);
    }
    return () => observer.disconnect();
  }, [rail, desktop, hidden]);
  // A finger anywhere near the phone's buttons reaches them; a mouse needs no more than the button.
  // With a mouse only the buttons take clicks: a click on the space around one would move the
  // keyboard off the screen to the app's page, where typing goes nowhere.
  const hitArea = desktop ? "pointer-events-auto" : STRIP_HIT_AREA[side];
  // Off at first, so the note arrives in a live region already there and is read out.
  const [noticeShown, setNoticeShown] = useState(false);
  useEffect(() => {
    if (shared) setNoticeShown(true);
  }, [shared]);
  useTimeout(() => setNoticeShown(false), shared && noticeShown ? STRIP_NOTICE_MS : null);
  // An error covers the top of the screen until it is dismissed or replaced by another. Once it has
  // cleared, the same text failing again shows again.
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  useEffect(() => {
    if (!error) setDismissedError(null);
  }, [error]);
  const release = (reason?: ComputerReleaseReason) => {
    const released = onRelease(reason);
    onFocusScreen();
    return released;
  };
  const setHidden = (next: boolean) => {
    controlColumnHiddenPreference.set(next);
    onFocusScreen();
  };
  const movedRows = desktop
    ? COLUMN_ROWS.filter((button) => moved.buttons.includes(button))
    : moved.buttons;
  // Both sides keep the same elements, so turning the phone keeps More and Teach as they were.
  // Hidden, the column stays mounted, so Teach in More keeps its state.
  // With a mouse, the parts pass clicks between their buttons through, as the foot does.
  const partEvents = desktop ? "pointer-events-none" : "pointer-events-auto";
  const part = `${partEvents} flex items-center${rail ? " flex-col gap-2" : ""}`;
  const display = hidden ? "hidden" : "flex";
  return (
    <div
      ref={stripRef}
      data-testid="computer-control-strip"
      data-side={rail ? "right" : "top"}
      data-desktop={desktop ? "" : undefined}
      className={`app-no-drag pointer-events-none absolute z-40 touch-none ${rail ? "inset-0" : "inset-x-0 top-0 flex flex-col"}`}
    >
      <div
        ref={rowRef}
        data-strip-part="row"
        hidden={hidden}
        className={
          rail
            ? `absolute top-0 right-0 ${display} flex-col items-center gap-2 py-1.5`
            : "flex items-center justify-between px-1"
        }
        style={rail ? { width: CONTROL_STRIP_SIZE_PX } : { height: CONTROL_STRIP_SIZE_PX }}
      >
        <div ref={leftRef} data-theme="dark" data-strip-part="left" className={part}>
          <ComputerReleaseActions
            takeoverRequested={takeoverRequested}
            size={rail ? "rail" : "sm"}
            className={`${hitArea} ${STRIP_COLORS}`}
            primaryClassName={hitArea}
            onRelease={release}
          />
        </div>
        <div ref={rightRef} data-theme="dark" data-strip-part="right" className={part}>
          <ComputerMoreMenu
            touch={!desktop}
            triggerSize={rail ? "icon-lg" : "icon-sm"}
            triggerClassName={`${hitArea} ${STRIP_COLORS} border`}
            side={rail ? "left" : "bottom"}
            align={rail ? "start" : "end"}
            onClosed={onFocusScreen}
            onOpenChange={onMoreOpenChange}
          >
            {(panel) => (
              <>
                {shared ? (
                  // The note over the screen goes after a while; here it can always be read again.
                  <p
                    data-testid="computer-shared-browser-more"
                    className="px-2.5 py-1 text-body-sm text-muted-foreground"
                  >
                    <Trans>Sites you sign in to stay signed in for everyone in this space</Trans>
                  </p>
                ) : null}
                {/* They leave More open, so a few taps zoom further. With a mouse they are the
                    screen page's buttons in the column instead. */}
                {desktop ? null : (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size={panel.rowSize}
                      className={ROW}
                      aria-label={t`Zoom in`}
                      disabled={!zoomable}
                      onClick={() => onZoom("in")}
                    >
                      <ZoomIn size={16} strokeWidth={1.8} />
                      <Trans>Zoom in</Trans>
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size={panel.rowSize}
                      className={ROW}
                      aria-label={t`Zoom out`}
                      disabled={!zoomable}
                      onClick={() => onZoom("out")}
                    >
                      <ZoomOut size={16} strokeWidth={1.8} />
                      <Trans>Zoom out</Trans>
                    </Button>
                  </>
                )}
                {/* They close More, which would cover the panel or screen they change. */}
                {movedRows.map((button) => (
                  <ScreenButtonRow
                    key={button}
                    button={button}
                    panel={panel}
                    pressed={moved.pressed.includes(button)}
                    zoomable={zoomable}
                    onPress={onScreenButton}
                  />
                ))}
                {runActive ? (
                  <ComputerStopRow panel={panel} disabled={stopDisabled} onStop={onStopRun} />
                ) : null}
                {moreRows(panel)}
                <Button
                  type="button"
                  variant="ghost"
                  size={panel.rowSize}
                  className={ROW}
                  data-computer-close=""
                  aria-label={t`Close computer`}
                  onClick={() => onClose()}
                >
                  <X size={16} strokeWidth={1.8} />
                  <Trans>Close computer</Trans>
                </Button>
              </>
            )}
          </ComputerMoreMenu>
        </div>
      </div>
      {desktop ? (
        <div
          ref={footRef}
          data-theme="dark"
          data-strip-part="foot"
          hidden={hidden}
          className={`pointer-events-none absolute right-0 bottom-0 ${display} flex-col items-center py-1.5`}
          style={{ width: CONTROL_STRIP_SIZE_PX }}
        >
          <Button
            type="button"
            variant="outline"
            size="icon-lg"
            className={`${hitArea} ${STRIP_COLORS}`}
            aria-label={t`Hide controls`}
            title={t`Hide controls`}
            onClick={() => setHidden(true)}
          >
            <ChevronRight size={16} strokeWidth={1.8} />
          </Button>
        </div>
      ) : null}
      {hidden ? (
        <ControlColumnHandle onRestore={() => setHidden(false)} onFocusScreen={onFocusScreen} />
      ) : null}
      {/* Under the bar, or over the top of the screen beside the whole rail, never over its
          buttons or the screen page's. */}
      <div
        data-testid="computer-strip-notices"
        className={`flex flex-col${rail ? " absolute top-0 left-0" : ""}`}
        style={
          rail
            ? { right: hidden ? 0 : CONTROL_STRIP_SIZE_PX * Math.max(1, moved.columns) }
            : undefined
        }
      >
        <div aria-live="polite" className="mx-auto flex max-w-full">
          {shared && noticeShown ? (
            <span
              data-testid="computer-shared-browser"
              className="mt-1 max-w-full rounded-md bg-popover px-2.5 py-1 text-center text-body-sm text-muted-foreground shadow-sm"
            >
              <Trans>Sites you sign in to stay signed in for everyone in this space</Trans>
            </span>
          ) : null}
        </div>
        {error && error !== dismissedError ? (
          <div className="pointer-events-auto mx-auto mt-1 flex max-w-full items-center gap-1 rounded-lg bg-popover pr-0.5 shadow-sm">
            <Notice tone="error" className="min-w-0 flex-1">
              {error}
            </Notice>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t`Dismiss`}
              onClick={() => {
                setDismissedError(error);
                onFocusScreen();
              }}
            >
              <X size={14} strokeWidth={1.8} />
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The handle's size and its distance from the screen's edges, in CSS px. */
const HANDLE_SIZE_PX = 36;
const HANDLE_MARGIN_PX = 8;
/** A press that moves less than this is a click. */
const HANDLE_DRAG_PX = 4;

type HandleDrag = {
  pointerId: number;
  startY: number;
  /** How far down the handle was, and how far it can go, in px from its highest place. */
  startTop: number;
  travel: number;
  moved: boolean;
};

/**
 * What is left of the hidden column: one round button on the right edge. A click brings the
 * column back; a drag moves it along the edge, and it stays there on this device. A press with the
 * mouse never takes the keyboard from the screen, and a drag gives it back to the screen as it
 * ends, so typing after a drag reaches the computer and Space or Enter does not press the handle.
 * Tabbed to, it is a button like any other.
 */
function ControlColumnHandle({
  onRestore,
  onFocusScreen,
}: {
  onRestore: () => void;
  onFocusScreen: () => void;
}) {
  const kept = controlHandlePositionPreference.use();
  const [dragged, setDragged] = useState<number | null>(null);
  const handleRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<HandleDrag | null>(null);
  // The click that ends a drag does not bring the column back.
  const dropped = useRef(false);
  const position = dragged ?? kept;
  const placeAt = (current: HandleDrag, clientY: number) =>
    clampHandlePosition((current.startTop + clientY - current.startY) / current.travel);
  const start = (event: ReactPointerEvent<HTMLButtonElement>) => {
    dropped.current = false;
    const area = handleRef.current?.parentElement?.getBoundingClientRect();
    const box = handleRef.current?.getBoundingClientRect();
    if (event.button !== 0 || !area || !box) return;
    drag.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startTop: box.top - area.top - HANDLE_MARGIN_PX,
      travel: area.height - box.height - 2 * HANDLE_MARGIN_PX,
      moved: false,
    };
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Without capture the drag still follows the pointer while it stays over the handle.
    }
  };
  const move = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (!current.moved && Math.abs(event.clientY - current.startY) < HANDLE_DRAG_PX) return;
    current.moved = true;
    if (current.travel > 0) setDragged(placeAt(current, event.clientY));
  };
  const end = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    // Whatever had the keyboard, as the handle tabbed to before this press, the screen has it now.
    onFocusScreen();
    if (!current.moved) return;
    dropped.current = true;
    if (current.travel > 0 && event.type === "pointerup") {
      controlHandlePositionPreference.set(placeAt(current, event.clientY));
    }
    setDragged(null);
  };
  return (
    <div
      ref={handleRef}
      data-theme="dark"
      data-strip-part="handle"
      className="pointer-events-none absolute right-1.5"
      // The share of the way down, from just under the top edge to just above the bottom one.
      style={
        {
          "--handle-position": position,
          top: `calc(${HANDLE_MARGIN_PX}px + (100% - ${HANDLE_SIZE_PX + 2 * HANDLE_MARGIN_PX}px) * var(--handle-position))`,
        } as CSSProperties
      }
    >
      <Button
        type="button"
        variant="outline"
        size="icon-lg"
        className={`pointer-events-auto rounded-full ${STRIP_COLORS}`}
        aria-label={t`Show controls`}
        title={t`Show controls`}
        // The mouse press would otherwise focus the handle, in the app's page.
        onMouseDown={(event) => event.preventDefault()}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onClick={() => {
          if (dropped.current) {
            dropped.current = false;
            return;
          }
          onRestore();
        }}
      >
        <ChevronLeft size={16} strokeWidth={1.8} />
      </Button>
    </div>
  );
}

/** Asks before Back on a phone ends control. */
export function ControlBackPrompt({
  open,
  touch,
  takeoverRequested,
  onCancel,
  onRelease,
  onStopTeaching,
  onClosed,
}: {
  open: boolean;
  touch: boolean;
  takeoverRequested: boolean;
  onCancel: () => void;
  onRelease: (reason?: ComputerReleaseReason) => void;
  /** Set during a recording, which ends through Stop teaching so its last input is kept. */
  onStopTeaching?: () => void;
  onClosed: () => void;
}) {
  const size = touch ? "xl" : "default";
  const teaching = !takeoverRequested && onStopTeaching;
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed();
      }}
    >
      <AlertDialogContent finalFocus={false}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {teaching ? <Trans>Stop teaching?</Trans> : <Trans>Exit control?</Trans>}
          </AlertDialogTitle>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel size={size}>
            <Trans>Cancel</Trans>
          </AlertDialogCancel>
          {takeoverRequested ? (
            <>
              <AlertDialogAction variant="outline" size={size} onClick={() => onRelease("skipped")}>
                <Trans>Skip</Trans>
              </AlertDialogAction>
              <AlertDialogAction size={size} onClick={() => onRelease("done")}>
                <Trans>I’m done</Trans>
              </AlertDialogAction>
            </>
          ) : teaching ? (
            <AlertDialogAction size={size} onClick={() => teaching()}>
              <Trans>Stop teaching</Trans>
            </AlertDialogAction>
          ) : (
            <AlertDialogAction size={size} onClick={() => onRelease()}>
              <Trans>Exit control</Trans>
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
