import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type { Bot, ComputerReleaseReason, ComputerStatus, TaughtSkill } from "@rakazo/contracts";
import { computerPreviewPlaceholder } from "@rakazo/i18n/computer-preview";
import { computerLabel } from "@rakazo/i18n/computer-usage";
import { BotAvatar, Button, toast } from "@rakazo/ui-web";
import { PanelLeft, X } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useRef } from "react";
import { ComputerRestartButton } from "../../../components/computers/ComputerRestartButton";
import { SaveScreenshotButton } from "../../../components/computers/SaveScreenshotButton";
import { IconTooltip } from "../../../components/IconTooltip";
import { TeachCaptureOverlay } from "../../../components/teach/TeachCaptureOverlay";
import { TeachComputerOverlayControl } from "../../../components/teach/TeachComputerOverlay";
import {
  TeachRecordingChrome,
  TeachStopButton,
} from "../../../components/teach/TeachRecordingChrome";
import { runsOnUserMachine } from "../../../lib/computers/computer-sandbox";
import {
  pasteClipboardIntoScreen,
  proxiedScreenCapability,
  screenFrames,
  screenIframeSandbox,
} from "../../../lib/computers/computer-screen";
import {
  DARWIN_WINDOW_CONTROLS_WIDTH_PX,
  desktopBridge,
  windowChromeKind,
} from "../../../lib/platform/desktop";
import { isApplePlatform } from "../shell-shortcuts";
import { ComputerReleaseActions } from "./computer-release-actions";
import { DesktopKindEmptyState } from "./computer-view";

type ComputerOverlayProps = {
  bot: Bot;
  computer: ComputerStatus | null;
  computerViewport: { height: number; offsetTop: number } | null;
  recordingSkill: TaughtSkill | null;
  teachBusy: boolean;
  hasControl: boolean;
  composerRunning: boolean;
  stopping: boolean;
  booting: boolean;
  sendError: string | null;
  embeddedScreenUrl: string | null;
  /** Changes to load the screen again in a new frame. */
  screenFrameKey?: string;
  heldScreen?: { url: string; key: string } | null;
  /** Whether the live frame reports a connected screen, which is when it can take a paste. */
  screenReady: boolean;
  screenFrameRef: (frame: HTMLIFrameElement | null) => void;
  computerScreenError: ReactNode;
  computerBooting: ReactNode;
  onStopTeaching: () => void | Promise<void>;
  onStopRun: () => void;
  onRelease: (reason?: ComputerReleaseReason) => Promise<void>;
  onTakeControl: () => void;
  onStart: () => void;
  onRefreshTeaching: () => Promise<void>;
  onComputerRestarted?: () => Promise<void>;
  chatShown?: boolean;
  /** Left out while recording, and where the screen is too narrow for both. */
  onToggleChat?: () => void;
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
  stopping,
  booting,
  sendError,
  embeddedScreenUrl,
  screenFrameKey,
  heldScreen,
  screenReady,
  screenFrameRef,
  computerScreenError,
  computerBooting,
  onStopTeaching,
  onStopRun,
  onRelease,
  onTakeControl,
  onStart,
  onRefreshTeaching,
  onComputerRestarted,
  chatShown = false,
  onToggleChat,
  onClose,
}: ComputerOverlayProps) {
  // The picture is taken on the server from the running computer, so it does not wait for the frame
  // to connect; a user's own machine has no screen here to take.
  const canSaveScreenshot = !runsOnUserMachine(computer) && computer?.state === "running";
  const frame = useRef<HTMLIFrameElement | null>(null);
  const liveFrameRef = useCallback(
    (element: HTMLIFrameElement | null) => {
      frame.current = element;
      screenFrameRef(element);
    },
    [screenFrameRef],
  );
  // The desktop app does not let pages read the clipboard, and neither does plain HTTP. Ctrl/Cmd+V
  // on the screen still works there.
  const canPaste =
    hasControl &&
    !recordingSkill &&
    computer?.state === "running" &&
    !computerScreenError &&
    proxiedScreenCapability(embeddedScreenUrl)?.policy === "control" &&
    !desktopBridge() &&
    Boolean(navigator.clipboard?.readText);
  // Rakazo's own screen page draws a Paste control for touch; a stock noVNC page has none.
  const screenHasTouchPaste = /\/embed\.html($|[?#])/.test(embeddedScreenUrl ?? "");
  const paste = async () => {
    if (!frame.current || (await pasteClipboardIntoScreen(frame.current))) return;
    const shortcut = isApplePlatform() ? "Cmd+V" : "Ctrl+V";
    toast.error(t`Couldn't read your clipboard. Click the screen and press ${shortcut}.`);
  };
  const chatLabel = chatShown ? t`Hide chat` : t`Show chat`;
  return (
    <div className="fixed inset-0 z-30 bg-background">
      <div
        data-testid="computer-viewport"
        className={`fixed ${chatShown ? "start-80 lg:start-96" : "start-0"} end-0 top-0 flex flex-col bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]`}
        style={{
          height: computerViewport ? `${computerViewport.height}px` : "100dvh",
          top: computerViewport ? `${computerViewport.offsetTop}px` : undefined,
        }}
      >
        <div
          data-testid="computer-chrome"
          className="app-no-drag flex items-center justify-between gap-2 border-b border-sidebar-border px-3 py-3.5 sm:gap-4 sm:px-[18px]"
          style={
            !chatShown && windowChromeKind(desktopBridge()) === "darwin"
              ? { paddingLeft: DARWIN_WINDOW_CONTROLS_WIDTH_PX + 18 }
              : undefined
          }
        >
          <div className="flex min-w-10 flex-1 items-center gap-3">
            {onToggleChat ? (
              <IconTooltip label={chatLabel}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground aria-pressed:bg-secondary aria-pressed:text-foreground"
                  aria-label={chatLabel}
                  aria-pressed={chatShown}
                  onClick={onToggleChat}
                >
                  <PanelLeft size={16} strokeWidth={1.8} />
                </Button>
              </IconTooltip>
            ) : null}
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
              <span
                className="truncate text-body-lg font-medium text-foreground max-sm:sr-only"
                dir="auto"
              >
                {computerLabel(computer?.mode, bot.name)}
              </span>
            )}
            {!recordingSkill && hasControl && computer?.shared ? (
              <span
                data-testid="computer-shared-browser"
                className="min-w-0 truncate text-body-sm text-muted-foreground max-sm:sr-only"
              >
                <Trans>Sites you sign in to stay signed in for everyone in this space</Trans>
              </span>
            ) : null}
          </div>
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1.5 sm:gap-3">
            {composerRunning ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={t`Stop`}
                data-testid="computer-overlay-stop"
                onClick={() => void onStopRun()}
                disabled={stopping}
              >
                <Trans>Stop</Trans>
              </Button>
            ) : null}
            {canPaste ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={screenHasTouchPaste ? "pointer-coarse:hidden" : undefined}
                data-testid="computer-paste"
                disabled={!screenReady}
                onClick={() => void paste()}
              >
                <Trans>Paste</Trans>
              </Button>
            ) : null}
            {recordingSkill ? (
              <TeachStopButton busy={teachBusy} onStop={onStopTeaching} />
            ) : hasControl ? (
              <ComputerReleaseActions
                takeoverRequested={Boolean(computer?.takeoverRequested)}
                onRelease={onRelease}
              />
            ) : computer?.state === "running" && computer.canControl !== false ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={booting}
                onClick={() => void onTakeControl()}
              >
                <Trans>Take control</Trans>
              </Button>
            ) : null}
            {!recordingSkill && computer?.canControl !== false ? (
              <TeachComputerOverlayControl
                key={bot.id}
                botId={bot.id}
                computer={computer}
                busy={teachBusy}
                onRefresh={onRefreshTeaching}
              />
            ) : null}
            {canSaveScreenshot ? (
              <SaveScreenshotButton key={`screenshot-${bot.id}`} botId={bot.id} />
            ) : null}
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-3">
              {onComputerRestarted && !computerScreenError && computer?.state === "running" ? (
                <ComputerRestartButton
                  botId={bot.id}
                  computer={computer}
                  onChanged={onComputerRestarted}
                  variant="menu"
                />
              ) : null}
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground"
                data-computer-close=""
                aria-label={t`Close computer`}
                onClick={() => onClose()}
              >
                <X size={16} strokeWidth={1.8} />
              </Button>
            </div>
          </div>
        </div>
        {sendError ? (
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
              {screenFrames(screenFrameKey, embeddedScreenUrl, heldScreen).map((screen) => (
                <iframe
                  key={screen.key}
                  title={screen.held ? undefined : t`Bot screen`}
                  aria-hidden={screen.held || undefined}
                  tabIndex={screen.held ? -1 : undefined}
                  ref={screen.held ? undefined : liveFrameRef}
                  src={screen.url}
                  sandbox={screenIframeSandbox(screen.url)}
                  className={`h-full w-full border-0 bg-black${screen.held ? " absolute inset-0" : ""}`}
                  allow="clipboard-read; clipboard-write; fullscreen"
                  style={{
                    pointerEvents: screen.held || recordingSkill || !hasControl ? "none" : "auto",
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
        </div>
      </div>
    </div>
  );
}
