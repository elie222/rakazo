import { useLingui } from "@lingui/react/macro";
import { pointAskFrameInset } from "@rakazo/contracts";
import {
  BotAvatar,
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@rakazo/ui-web";
import { AppWindow, Ellipsis, X } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { desktopBridge } from "../../../lib/platform/desktop";
import type { ChatTarget } from "../../../lib/query/query";
import { useEventListener } from "../../../lib/use-event-listener";
import { MessagePinsProvider } from "../chat/message-pins";
import { FileDropZoneContext } from "../composer/use-composer-file-drop";
import { isEditableTarget } from "../shell-shortcuts";
import { PointLive } from "./point-live";
import { PointPanelContext } from "./point-panel-context";
import { pointPanelParts } from "./point-panel-parts";
import type { PointAsk } from "./use-point-ask";
import "./point-ask.css";

export function PointAskColumn({
  pointAsk,
  pinTarget,
  onJump,
  children,
  composer,
}: {
  pointAsk: PointAsk;
  pinTarget?: ChatTarget;
  onJump?: (messageId: string) => void;
  children: ReactNode;
  composer: ReactNode;
}) {
  const [dropZone, setDropZone] = useState<HTMLElement | null>(null);
  return (
    <main ref={setDropZone} className="visible fixed inset-0 z-50 flex flex-col bg-transparent">
      <PointAskLayout
        pointAsk={pointAsk}
        transcript={
          <MessagePinsProvider target={pinTarget} onJump={onJump}>
            {children}
          </MessagePinsProvider>
        }
        composer={<FileDropZoneContext value={dropZone}>{composer}</FileDropZoneContext>}
      />
    </main>
  );
}

export function PointAskLayout({
  pointAsk,
  transcript,
  composer,
}: {
  pointAsk: PointAsk;
  transcript: ReactNode;
  composer: ReactNode;
}) {
  const { t } = useLingui();
  const { bridge, state, bots, active, owner, choices, navigate } = pointAsk;
  const selected = bots.find((bot) => bot.id === state.botId);
  useEffect(() => {
    if (selected && selected.id !== active?.id && state.phase !== "panel")
      navigate(`/app/${selected.id}`);
  }, [selected, active?.id, navigate, state.phase]);

  const composing = state.phase !== "panel";
  const contentRef = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState(false);
  const inset = pointAskFrameInset(desktopBridge()?.platform ?? "");
  const framed = inset > 0;
  const edge = framed ? "point-lift" : "point-edge";

  useEffect(() => {
    document.documentElement.classList.add("point-ask");
    return () => document.documentElement.classList.remove("point-ask");
  }, []);

  const picked = state.sources.map((pick) => pick.key).join();
  const inserted = useRef({ session: -1, text: "", shown: "" });
  useEffect(() => {
    if (state.phase === "picking") return;
    const input = document.querySelector<HTMLTextAreaElement>("textarea[name=chat-message]");
    if (!input || input.disabled) return;
    const before = inserted.current;
    const typed = state.typed ?? "";
    const kept = before.session === state.session && typed.startsWith(before.text);
    const next = typed.slice(kept ? before.text.length : 0);
    const shown = `${state.phase}:${state.session}:${picked}:${active?.id}`;
    if (!next && shown === before.shown) return;
    input.focus();
    if (next && !document.execCommand("insertText", false, next)) return;
    inserted.current = { session: state.session, text: typed, shown };
  });

  useEffect(() => {
    const content = contentRef.current;
    if (state.phase !== "composing" || !content) return;
    const observer = new ResizeObserver(() => void bridge.layout(content.offsetHeight));
    observer.observe(content);
    return () => observer.disconnect();
  }, [bridge, state.phase, active?.id]);

  function close() {
    setClosing(true);
    void bridge.close();
  }

  function openBot(id: string) {
    if (!owner || !bots.some((bot) => bot.id === id)) return;
    void bridge.setBots(choices, id, owner);
    if (state.phase === "panel") navigate(`/app/${id}`);
  }

  function cycle(step: 1 | -1) {
    if (bots.length < 2 || pointAsk.sending) return;
    const index = bots.findIndex((bot) => bot.id === active?.id);
    openBot(bots[(index + step + bots.length) % bots.length]!.id);
  }

  useEventListener(window, "keydown", (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (
      event.key === "Tab" &&
      !composing &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !isEditableTarget(event.target)
    ) {
      event.preventDefault();
      cycle(event.shiftKey ? -1 : 1);
    }
  });

  // The first render precedes the desktop session and can have an empty bot roster.
  if (state.phase === "picking") return null;

  if (composing) {
    return (
      <div style={{ padding: inset }}>
        <div
          ref={contentRef}
          className={cn(
            "w-full overflow-hidden rounded-[24px] bg-popover text-popover-foreground",
            edge,
            "point-muted",
          )}
        >
          {pointAsk.awaitingDestination ? (
            <div className="flex items-center gap-2 py-2 ps-4 pe-2 text-body-sm">
              <div className="min-w-0 flex-1">
                {!pointAsk.retryDestination
                  ? t`Loading…`
                  : pointAsk.destinationError
                    ? t`Couldn’t check Space membership.`
                    : t`Point and Ask is unavailable in this chat. Enable it in Members if you’re the only member, or choose a private chat.`}
                <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
                  {bots
                    .filter((bot) => bot.conversationMode === "private")
                    .map((bot) => (
                      <Button
                        key={bot.id}
                        size="sm"
                        variant="secondary"
                        onClick={() => pointAsk.choosePrivate(bot.id)}
                      >
                        <span className="truncate">{t`Ask ${bot.name} privately`}</span>
                      </Button>
                    ))}
                </div>
              </div>
              {pointAsk.retryDestination && (
                <Button variant="ghost" onClick={pointAsk.retryDestination}>{t`Try again`}</Button>
              )}
              <Button variant="ghost" size="icon" aria-label={t`Close`} onClick={close}>
                <X />
              </Button>
            </div>
          ) : state.startLive || bots.length ? (
            <div className="flex items-center">
              {!state.startLive && <div className="point-composer min-w-0 flex-1">{composer}</div>}
              {pointAsk.live &&
              (state.startLive || (active && state.botId === active.id)) &&
              state.liveDeviceId &&
              (state.sources.length === 1 || (state.startLive && !state.sources.length)) &&
              state.phase === "composing" &&
              state.sources[0]?.source.role !== "region" ? (
                <PointLive
                  key={JSON.stringify([state.session, state.botId, state.liveDeviceId, picked])}
                  autoStart={state.startLive}
                  localSpeech={state.localSpeech}
                  alternateApp={state.liveAlternate}
                  shareWindow={(enabled, consent) =>
                    bridge.shareWindow?.(state.session, enabled, consent)
                  }
                  onHighlight={(label, window) =>
                    void bridge.highlight?.(state.session, label, window)
                  }
                  selection={state.sources[0]?.source.label}
                  targetApp={state.liveApp ?? state.sources[0]?.source.app ?? ""}
                  app={state.sources[0]?.source.app ?? ""}
                  deviceId={state.liveDeviceId}
                  botId={state.startLive ? undefined : active?.id}
                  close={close}
                />
              ) : state.startLive ? (
                <div className="flex w-full items-center gap-2 py-2 ps-4 pe-2 text-body-sm">
                  <span className="flex-1">
                    {!state.liveDeviceId
                      ? t`Enable computer access in Live control settings.`
                      : !pointAsk.live
                        ? t`Check that live calls are ready in Voice settings.`
                        : t`Connecting…`}
                  </span>
                  <Button variant="ghost" size="icon" aria-label={t`Close`} onClick={close}>
                    <X />
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flex items-center gap-2 py-2 ps-4 pe-2 text-body-sm">
              <span className="flex-1">{t`Use a private chat or enable Point and Ask in Members if you’re the only member. For voice control, choose Live control from the Rakazo menu.`}</span>
              <Button variant="ghost" size="icon" aria-label={t`Close`} onClick={close}>
                <X />
              </Button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const openInApp = active ? () => void bridge.openInApp(active.id) : null;

  return (
    <PointPanelContext value={{ icons: pointAsk.icons, since: pointAsk.since, ...pointPanelParts }}>
      <div className="h-full" style={{ padding: inset }}>
        <div
          className={cn(
            "point-panel-open flex h-full flex-col overflow-hidden bg-background text-foreground transition-opacity duration-300 motion-reduce:transition-none",
            edge,
            closing && "opacity-0",
          )}
        >
          <header className="point-header app-drag grid shrink-0 items-center px-3 pt-3 pb-1">
            <Button
              variant="secondary"
              size="icon-lg"
              className="app-no-drag rounded-full"
              aria-label={t`Close`}
              onClick={close}
            >
              <X />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                disabled={pointAsk.sending}
                render={
                  <Button
                    variant="secondary"
                    size="lg"
                    className="app-no-drag max-w-56 gap-2 rounded-full ps-1.5 pe-3.5"
                    aria-label={t`Bot to ask`}
                  />
                }
              >
                {active ? (
                  <BotAvatar
                    avatarSet={active.avatarSet}
                    color={active.color}
                    identity={active.id}
                    size={24}
                  />
                ) : null}
                <span className="truncate">{active?.name}</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="center" className="max-h-[75vh] overflow-y-auto">
                <DropdownMenuRadioGroup
                  value={active?.id}
                  onValueChange={(id) => openBot(String(id))}
                >
                  {bots.map((bot) => (
                    <DropdownMenuRadioItem key={bot.id} value={bot.id}>
                      <BotAvatar
                        avatarSet={bot.avatarSet}
                        color={bot.color}
                        identity={bot.id}
                        size={18}
                      />
                      <span className="truncate">{bot.name}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="secondary"
                    size="icon-lg"
                    className="app-no-drag justify-self-end rounded-full"
                    aria-label={t`More`}
                  />
                }
              >
                <Ellipsis />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={!openInApp} onClick={() => openInApp?.()}>
                  <AppWindow />
                  {t`Open in Rakazo`}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </header>
          <div className="relative flex min-h-0 flex-1 flex-col">{transcript}</div>
          <div className="point-muted">{composer}</div>
        </div>
      </div>
    </PointPanelContext>
  );
}
