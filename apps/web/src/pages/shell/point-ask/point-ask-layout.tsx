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
import { useEventListener } from "../../../lib/use-event-listener";
import { isEditableTarget } from "../shell-shortcuts";
import { PointPanelContext } from "./point-panel-context";
import type { PointAsk } from "./use-point-ask";
import "./point-ask.css";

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
  const { bridge, state, bots, active, open: openBot } = pointAsk;
  const composing = state.phase !== "panel";
  const contentRef = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState(false);
  const inset = pointAskFrameInset(desktopBridge()?.platform ?? "");
  const framed = inset > 0;
  const lift =
    framed &&
    "shadow-[0_12px_32px_-8px_rgb(0_0_0/0.28),0_2px_6px_rgb(0_0_0/0.06),inset_0_0_0_0.5px_var(--glass-stroke)]";
  const muted =
    "[&_[data-slot=button].border-border]:border-transparent [&_[data-slot=button].border-border]:bg-muted";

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

  if (composing) {
    return (
      <div style={{ padding: inset }}>
        <div
          ref={contentRef}
          className={cn(
            "w-full overflow-hidden rounded-[24px] bg-popover text-popover-foreground shadow-[inset_0_0_0_0.5px_var(--glass-stroke)]",
            lift,
            muted,
          )}
        >
          {composer}
        </div>
      </div>
    );
  }

  const openInApp = active ? () => void bridge.openInApp(active.id) : null;

  return (
    <PointPanelContext value={{ icons: pointAsk.icons, since: pointAsk.since }}>
      <div className="h-full" style={{ padding: inset }}>
        <div
          className={cn(
            "point-panel-open flex h-full flex-col overflow-hidden rounded-[30px] bg-background text-foreground shadow-[inset_0_0_0_0.5px_var(--glass-stroke)] transition-opacity duration-300 motion-reduce:transition-none",
            lift,
            closing && "opacity-0",
          )}
        >
          <header className="app-drag grid shrink-0 grid-cols-[1fr_auto_1fr] items-center px-3 pt-3 pb-1">
            <Button
              variant="secondary"
              size="icon-lg"
              className="app-no-drag justify-self-start rounded-full"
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
          <div className={muted}>{composer}</div>
        </div>
      </div>
    </PointPanelContext>
  );
}
