import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { Bot, ComputerReleaseReason, ComputerStatus, TaughtSkill } from "@rakazo/contracts";
import { computerPreviewPlaceholder } from "@rakazo/i18n/computer-preview";
import { computerLabel } from "@rakazo/i18n/computer-usage";
import { BotAvatar, Button } from "@rakazo/ui-web";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { SaveScreenshotButton } from "../../../components/computers/SaveScreenshotButton";
import { TeachCaptureOverlay } from "../../../components/teach/TeachCaptureOverlay";
import { TeachComputerOverlayControl } from "../../../components/teach/TeachComputerOverlay";
import {
  TeachRecordingChrome,
  TeachStopButton,
} from "../../../components/teach/TeachRecordingChrome";
import { runsOnUserMachine } from "../../../lib/computers/computer-sandbox";
import { screenFrames, screenIframeSandbox } from "../../../lib/computers/computer-screen";
import type { HostClipboard } from "../../../lib/computers/host-clipboard";
import { attachHostClipboard } from "../../../lib/computers/host-clipboard";
import { noteMousePointer, useTouchLayout } from "../../../lib/computers/pointer-kind";
import { readLandscape, subscribeLandscape } from "../../../lib/computers/screen-orientation";
import { useMedia } from "../../../lib/pages/pages";
import {
  DARWIN_TITLE_BAR_HEIGHT_PX,
  DARWIN_WINDOW_CONTROLS_WIDTH_PX,
  desktopBridge,
  windowChromeKind,
} from "../../../lib/platform/desktop";
import { useEventListener } from "../../../lib/use-event-listener";
import type {
  ComputerMorePanel,
  ControlStripSpace,
  MovedScreenButtons,
  ScreenButton,
} from "./computer-control-bar";
import {
  ComputerControlBar,
  ComputerControlStrip,
  ComputerMoreMenu,
  ComputerStopRow,
  ControlBackPrompt,
  SCREEN_BUTTONS,
} from "./computer-control-bar";
import { DesktopKindEmptyState } from "./computer-view";
import {
  ignoreFailure,
  useControlBackGuard,
  useControlPageLock,
  useScreenWakeLock,
} from "./use-control-page-lock";

function useLandscape() {
  return useSyncExternalStore(subscribeLandscape, readLandscape, () => false);
}

const NOTHING_MOVED: MovedScreenButtons = { buttons: [], pressed: [], columns: 1 };
// How long control waits for a screen page to say whether it lays itself out for the bar.
const BAR_DECIDE_WAIT_MS = 1500;

/** The screen page's buttons named in `value`, known ones only, in the order they move. */
const screenButtons = (value: unknown): ScreenButton[] =>
  Array.isArray(value) ? SCREEN_BUTTONS.filter((name) => value.includes(name)) : [];

type ComputerOverlayProps = {
  bot: Bot;
  computer: ComputerStatus | null;
  computerViewport: { height: number; offsetTop: number } | null;
  recordingSkill: TaughtSkill | null;
  teachBusy: boolean;
  hasControl: boolean;
  composerRunning: boolean;
  sending: boolean;
  booting: boolean;
  sendError: string | null;
  embeddedScreenUrl: string | null;
  /** Changes to load the screen again in a new frame. */
  screenFrameKey?: string;
  heldScreen?: { url: string; key: string } | null;
  screenFrameRef: (frame: HTMLIFrameElement | null) => void;
  computerScreenError: ReactNode;
  computerBooting: ReactNode;
  onStopTeaching: () => void | Promise<void>;
  onStopRun: () => void;
  onRelease: (reason?: ComputerReleaseReason) => Promise<void>;
  onTakeControl: () => void;
  onStart: () => void;
  onRefreshTeaching: () => Promise<void>;
  onClose: () => void;
};

export function ComputerOverlay({
  bot,
  computer,
  computerViewport,
  recordingSkill,
  teachBusy,
  hasControl,
  composerRunning,
  sending,
  booting,
  sendError,
  embeddedScreenUrl,
  screenFrameKey,
  heldScreen,
  screenFrameRef,
  computerScreenError,
  computerBooting,
  onStopTeaching,
  onStopRun,
  onRelease,
  onTakeControl,
  onStart,
  onRefreshTeaching,
  onClose,
}: ComputerOverlayProps) {
  // Teaching keeps the windowed layout; any other control fills the page. Teaching holds the same
  // control, so the page stays locked and Back still asks.
  const inControl = hasControl && !recordingSkill;
  // The picture is taken on the server from the running computer, so it does not wait for the frame
  // to connect; a user's own machine has no screen here to take.
  const canSaveScreenshot = !runsOnUserMachine(computer) && computer?.state === "running";
  useControlPageLock(hasControl);
  useScreenWakeLock(hasControl);
  const backGuard = useControlBackGuard(hasControl);
  useEventListener(document, "keydown", (event) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229
    ) {
      return;
    }
    // Consumed either way, so the chat under the view keeps its draft and reply. While in control,
    // Esc belongs to the remote computer; a recording keeps its windowed Esc-to-close.
    event.preventDefault();
    if (!backGuard.asking && (!hasControl || recordingSkill)) onClose();
  });
  // A touchscreen laptop the browser takes for a phone is laid out for a mouse from the first move
  // of its touchpad or mouse, until the page loads again.
  const touch = useTouchLayout();
  const [moreOpen, setMoreOpen] = useState(false);
  const previewTakesTouch = (url: string) => touch && !moreOpen && /[?&#]view_only=true/.test(url);
  // Rows of small controls would clip Take control and Close on a phone.
  const narrow = useMedia("(max-width: 639px)");
  const compactHeader = (narrow || touch) && !recordingSkill;
  const headerTouch = touch && !recordingSkill;
  const darwinChrome = windowChromeKind(desktopBridge()) === "darwin";
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const setFrame = useCallback(
    (frame: HTMLIFrameElement | null) => {
      frameRef.current = frame;
      screenFrameRef(frame);
    },
    [screenFrameRef],
  );
  const focusScreen = useCallback(() => {
    const frame = frameRef.current;
    if (!frame) return;
    frame.focus();
    frame.contentWindow?.postMessage({ rakazoScreenFocus: true }, "*");
  }, []);
  // With a keyboard and mouse, a screen in control takes the keyboard as it loads and as control
  // starts. Taking control loads a new screen and removes the button that took it, or leaves the
  // chat card's button focused under this view, so typing would otherwise go nowhere until a click
  // on the screen. Focus the person put on this view's own controls, or in a menu or dialog, stays.
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const takesKeyboard = (url: string | undefined) => {
    if (!url || touch || recordingSkill || /[?&#]view_only=true/.test(url)) return false;
    const active = document.activeElement;
    if (!active || active === document.body || active instanceof HTMLIFrameElement) return true;
    if (active.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'))
      return false;
    return !overlayRef.current?.contains(active);
  };
  const takeKeyboard = useEffectEvent(() => {
    if (takesKeyboard(frameRef.current?.getAttribute("src") ?? undefined)) focusScreen();
  });
  // So does one laid out for a mouse while in control, as a touchscreen laptop is from the first
  // move of its touchpad, though it took control by touch.
  useEffect(() => {
    if (inControl && !touch) takeKeyboard();
  }, [inControl, touch]);
  // With a keyboard and mouse, what the person copied here goes to the computer whenever they come
  // back to the screen, so their own paste keys paste it there; no key is changed on the way. A
  // phone's screen page reads its clipboard itself.
  const hostClipboard = useRef<HostClipboard | null>(null);
  useEffect(() => {
    if (!hasControl || touch) return;
    const carrier = attachHostClipboard({ frame: () => frameRef.current });
    hostClipboard.current = carrier;
    return () => {
      carrier.stop();
      hostClipboard.current = null;
    };
  }, [hasControl, touch]);
  // On a phone in control, a thin bar holds Exit control and More, and the screen page fills the
  // rest of its row with the screen's own buttons. It needs to know how much room they leave. Only
  // a screen page that said it can do this gets the bar, or with a mouse the column; an older one
  // keeps the floating bar. The answer holds while a new frame loads, as on a reconnect, so the bar
  // does not flicker; a page that finished loading without saying so (its modules run before load)
  // turns it off.
  const [barSupported, setBarSupported] = useState(false);
  // A page from before the column says only that it supports the phone's bar, from its touch path,
  // as on a touchscreen laptop used with a mouse. The column waits for a page that says it can lay
  // itself out for it too; until then a mouse keeps the floating bar.
  const [columnSupported, setColumnSupported] = useState(false);
  const supportHeard = useRef<{ column: boolean } | null>(null);
  // Until a page says it supports the bar or finishes loading, neither the bar nor the floating
  // one shows, so the floating one never flashes before the bar. Without a page to wait for, or
  // after a short wait for one that does not load, the floating one shows, so Exit control is
  // always there. Each screen address waits anew, as taking control loads a new page.
  const screenUrlRef = useRef(embeddedScreenUrl);
  screenUrlRef.current = embeddedScreenUrl;
  const [decidedUrl, setDecidedUrl] = useState<string | null | undefined>(undefined);
  const barDecided = decidedUrl === (embeddedScreenUrl ?? null);
  const setBarDecided = useCallback(() => setDecidedUrl(screenUrlRef.current ?? null), []);
  useTimeout(setBarDecided, barDecided ? null : BAR_DECIDE_WAIT_MS, embeddedScreenUrl);
  // Zoom in and out sit in the bar's More. The page says when it cannot zoom, as in direct touch.
  const [zoomable, setZoomable] = useState(true);
  // So do the page's own buttons its bar has no room for, as the page says. A page says which
  // right after it says it supports the bar, so a new page starts with none until it does.
  const [moved, setMoved] = useState(NOTHING_MOVED);
  useEventListener(window, "message", (event) => {
    const frameWindow = frameRef.current?.contentWindow;
    if (!frameWindow || event.source !== frameWindow) return;
    const data = event.data as {
      rakazoHostBarSupported?: unknown;
      rakazoHostBarDesktop?: unknown;
      rakazoHostBarZoomable?: unknown;
      rakazoHostBarMoved?: { buttons?: unknown; pressed?: unknown; columns?: unknown } | null;
      rakazoPointerMouse?: unknown;
    } | null;
    // Over the screen, only its page sees the mouse.
    if (data?.rakazoPointerMouse === true) noteMousePointer();
    if (data?.rakazoHostBarSupported) {
      const column = data.rakazoHostBarDesktop === true;
      supportHeard.current = { column };
      setBarSupported(true);
      setColumnSupported(column);
      setMoved(NOTHING_MOVED);
      setBarDecided();
      // A new page keeps its buttons out of sight until it hears where they go. With the bar or
      // column already up, as on a reconnect, it hears now rather than after the page loads.
      if (inControl && (touch || column) && stripSpace.current) tellScreenAboutStrip();
    }
    if (typeof data?.rakazoHostBarZoomable === "boolean") setZoomable(data.rakazoHostBarZoomable);
    if (data?.rakazoHostBarMoved && typeof data.rakazoHostBarMoved === "object") {
      const { buttons, pressed, columns } = data.rakazoHostBarMoved;
      setMoved({
        buttons: screenButtons(buttons),
        pressed: screenButtons(pressed),
        columns: Number.isInteger(columns) && (columns as number) > 0 ? (columns as number) : 1,
      });
    }
  });
  const zoomScreen = useCallback((direction: "in" | "out") => {
    frameRef.current?.contentWindow?.postMessage({ rakazoHostBarZoom: direction }, "*");
  }, []);
  const pressScreenButton = useCallback((button: ScreenButton) => {
    frameRef.current?.contentWindow?.postMessage({ rakazoHostBarAction: button }, "*");
  }, []);
  const onScreenLoaded = useCallback(() => {
    setBarSupported(supportHeard.current !== null);
    setColumnSupported(supportHeard.current?.column ?? false);
    supportHeard.current = null;
    setBarDecided();
  }, []);
  // With a mouse the same controls are a dark column on the right, beside the screen, which a
  // desktop window has room for without making the screen any smaller.
  const strip = inControl && barSupported && (touch || columnSupported);
  // Once the floating bar shows in control, it stays through new screen addresses (a reconnect,
  // or the control page after the view-only one), so an older page's Exit and Hide never blink.
  const floatingHeld = useRef(false);
  const floating =
    inControl && !strip && (barDecided || !embeddedScreenUrl || floatingHeld.current);
  floatingHeld.current = floating;
  const landscape = useLandscape();
  const stripSide = !touch || landscape ? "right" : "top";
  const stripSpace = useRef<ControlStripSpace | null>(null);
  // More's rows hold still while it is open: opening it takes the phone keyboard down, which gives
  // the page's buttons room again.
  const stripMoreOpen = useRef(false);
  const onStripMoreOpen = useCallback((open: boolean) => {
    stripMoreOpen.current = open;
    frameRef.current?.contentWindow?.postMessage({ rakazoHostBarMoreOpen: open }, "*");
  }, []);
  // The page that laid itself out for the bar, which is the one to give its room back.
  const barWindow = useRef<Window | null>(null);
  const tellScreenAboutStrip = useCallback(() => {
    const space = stripSpace.current;
    const frameWindow = frameRef.current?.contentWindow;
    if (!space || !frameWindow) return;
    frameWindow.postMessage({ rakazoHostBar: space }, "*");
    // A page loaded while More is open keeps its rows too.
    if (stripMoreOpen.current) frameWindow.postMessage({ rakazoHostBarMoreOpen: true }, "*");
    barWindow.current = frameWindow;
  }, []);
  // A bar that goes away while the same screen stays, as when teaching starts, gives its room back.
  useEffect(() => {
    if (strip || !barWindow.current) return;
    stripSpace.current = null;
    barWindow.current.postMessage({ rakazoHostBar: { left: 0, right: 0, height: 0 } }, "*");
    barWindow.current = null;
  }, [strip]);
  const onStripSpace = useCallback(
    (space: ControlStripSpace) => {
      stripSpace.current = space;
      tellScreenAboutStrip();
    },
    [tellScreenAboutStrip],
  );
  const teachControl = (row?: ComputerMorePanel["rowSize"]) => (
    <TeachComputerOverlayControl
      key={bot.id}
      botId={bot.id}
      computer={computer}
      busy={teachBusy}
      row={row}
      onRefresh={onRefreshTeaching}
    />
  );
  const saveScreenshot = (row?: ComputerMorePanel["rowSize"]) =>
    canSaveScreenshot ? (
      <SaveScreenshotButton key={`screenshot-${bot.id}`} botId={bot.id} row={row} />
    ) : null;
  const moreRows = (panel: ComputerMorePanel) => (
    <>
      {teachControl(panel.rowSize)}
      {saveScreenshot(panel.rowSize)}
    </>
  );
  return (
    <div ref={overlayRef} className="fixed inset-0 z-30 bg-background">
      <div
        data-testid="computer-viewport"
        className={`fixed inset-x-0 top-0 flex flex-col bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]${hasControl ? " touch-none" : ""}`}
        style={{
          height: computerViewport ? `${computerViewport.height}px` : "100dvh",
          top: computerViewport ? `${computerViewport.offsetTop}px` : undefined,
        }}
      >
        {inControl ? (
          darwinChrome ? (
            <div
              data-testid="computer-title-bar-strip"
              aria-hidden
              className="app-drag shrink-0"
              style={{ height: DARWIN_TITLE_BAR_HEIGHT_PX }}
            />
          ) : null
        ) : (
          <div
            data-testid="computer-chrome"
            className="app-no-drag flex items-center justify-between gap-4 border-b border-sidebar-border px-[18px] py-3.5"
            style={darwinChrome ? { paddingLeft: DARWIN_WINDOW_CONTROLS_WIDTH_PX + 18 } : undefined}
          >
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <BotAvatar
                avatarSet={bot.avatarSet}
                color={bot.color}
                identity={bot.id}
                size={28}
                status={bot.status}
              />
              {recordingSkill ? (
                <TeachRecordingChrome
                  recording={recordingSkill}
                  botId={bot.id}
                  busy={teachBusy}
                  onStop={onStopTeaching}
                  variant="overlay"
                />
              ) : (
                <span className="truncate text-body-lg font-medium text-foreground" dir="auto">
                  {computerLabel(computer?.mode, bot.name)}
                </span>
              )}
            </div>
            <div className={`flex items-center ${compactHeader ? "gap-1" : "gap-3"}`}>
              {composerRunning && !compactHeader ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={t`Stop`}
                  data-testid="computer-overlay-stop"
                  onClick={() => void onStopRun()}
                  disabled={sending}
                >
                  <Trans>Stop</Trans>
                </Button>
              ) : null}
              {recordingSkill ? (
                <TeachStopButton busy={teachBusy} onStop={onStopTeaching} />
              ) : computer?.state === "running" ? (
                <Button
                  type="button"
                  variant="outline"
                  size={headerTouch ? "xl" : "sm"}
                  disabled={booting}
                  onClick={() => void onTakeControl()}
                >
                  <Trans>Take control</Trans>
                </Button>
              ) : null}
              {compactHeader ? (
                composerRunning || !runsOnUserMachine(computer) ? (
                  <ComputerMoreMenu touch={touch} onOpenChange={setMoreOpen}>
                    {(panel) => (
                      <>
                        {composerRunning ? (
                          <ComputerStopRow
                            panel={panel}
                            disabled={sending}
                            onStop={() => void onStopRun()}
                          />
                        ) : null}
                        {moreRows(panel)}
                      </>
                    )}
                  </ComputerMoreMenu>
                ) : null
              ) : (
                <>
                  {!recordingSkill ? teachControl() : null}
                  {saveScreenshot()}
                </>
              )}
              <Button
                variant="ghost"
                size={headerTouch ? "icon-xl" : "icon-sm"}
                className="text-muted-foreground"
                data-computer-close=""
                aria-label={t`Close computer`}
                onClick={() => onClose()}
              >
                <X size={16} strokeWidth={1.8} />
              </Button>
            </div>
          </div>
        )}
        {sendError && !inControl ? (
          <div
            role="alert"
            className="border-b border-destructive/40 bg-destructive/10 px-[18px] py-2 text-body-sm text-destructive"
          >
            {sendError}
          </div>
        ) : null}
        <div className="relative min-h-0 flex-1 bg-background">
          {runsOnUserMachine(computer) ? (
            <DesktopKindEmptyState className="grid h-full place-items-center px-8 text-center text-body text-muted-foreground/80" />
          ) : computer?.state === "running" && embeddedScreenUrl && !computerScreenError ? (
            <>
              {screenFrames(screenFrameKey, embeddedScreenUrl, heldScreen).map((frame) => (
                <iframe
                  key={frame.key}
                  title={frame.held ? undefined : t`Bot screen`}
                  aria-hidden={frame.held || undefined}
                  tabIndex={frame.held ? -1 : undefined}
                  ref={frame.held ? undefined : setFrame}
                  src={frame.url}
                  sandbox={screenIframeSandbox(frame.url)}
                  className={`h-full w-full border-0 bg-black${frame.held ? " absolute inset-0" : ""}`}
                  allow="clipboard-read; clipboard-write; fullscreen"
                  onLoad={
                    frame.held
                      ? undefined
                      : () => {
                          onScreenLoaded();
                          if (strip) tellScreenAboutStrip();
                          // Teaching keeps the window with no bar: the page's buttons need not wait.
                          else if (hasControl && !inControl) {
                            frameRef.current?.contentWindow?.postMessage(
                              { rakazoHostBar: { left: 0, right: 0, height: 0 } },
                              "*",
                            );
                          }
                          if (takesKeyboard(frame.url)) focusScreen();
                          hostClipboard.current?.pageLoaded();
                        }
                  }
                  style={{
                    // On a phone, a view-only frame takes touches so it can zoom and pan. An open
                    // menu keeps them, so a tap on the screen closes it.
                    pointerEvents:
                      frame.held || recordingSkill || (!hasControl && !previewTakesTouch(frame.url))
                        ? "none"
                        : "auto",
                  }}
                />
              ))}
              {bot ? (
                <TeachCaptureOverlay
                  botId={bot.id}
                  skill={recordingSkill}
                  enabled={Boolean(recordingSkill)}
                  screenWidth={computer?.screenWidth}
                  screenHeight={computer?.screenHeight}
                />
              ) : null}
            </>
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
          {strip ? (
            <ComputerControlStrip
              side={stripSide}
              desktop={!touch}
              takeoverRequested={Boolean(computer?.takeoverRequested)}
              shared={Boolean(computer?.shared)}
              error={sendError}
              runActive={composerRunning}
              stopDisabled={sending}
              zoomable={zoomable}
              moved={moved}
              onRelease={onRelease}
              onStopRun={() => void onStopRun()}
              onClose={onClose}
              onFocusScreen={focusScreen}
              onZoom={zoomScreen}
              onScreenButton={pressScreenButton}
              onMoreOpenChange={onStripMoreOpen}
              moreRows={moreRows}
              onSpace={onStripSpace}
            />
          ) : floating ? (
            <ComputerControlBar
              touch={touch}
              takeoverRequested={Boolean(computer?.takeoverRequested)}
              shared={Boolean(computer?.shared)}
              error={sendError}
              runActive={composerRunning}
              stopDisabled={sending}
              onRelease={onRelease}
              onStopRun={() => void onStopRun()}
              onClose={onClose}
              onFocusScreen={focusScreen}
              moreRows={moreRows}
            />
          ) : null}
        </div>
      </div>
      <ControlBackPrompt
        open={backGuard.asking}
        touch={touch}
        takeoverRequested={Boolean(computer?.takeoverRequested)}
        onCancel={backGuard.stay}
        onRelease={(reason) => void backGuard.answer(() => onRelease(reason))}
        onStopTeaching={
          recordingSkill
            ? () =>
                void backGuard.answer(async () => {
                  await ignoreFailure(Promise.resolve(onStopTeaching()));
                })
            : undefined
        }
        onClosed={() => {
          // A recording reads keys from the page; inside the frame they would go unrecorded.
          if (!recordingSkill) focusScreen();
        }}
      />
    </div>
  );
}
