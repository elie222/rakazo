import type { Bot, ComputerStatus, ProductEvent } from "@rakazo/contracts";
import { hasLab } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { useCallback, useRef, useState } from "react";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { useEventListener } from "../../../lib/use-event-listener";
import { isComposingKey } from "../shell-shortcuts";
import type { ScreenComment } from "./computer-side-panel";
import { ComputerSidePanel, screenCommentFiles } from "./computer-side-panel";
import { useBrowserState, useSharedScreen } from "./use-shared-screen";

/**
 * Side panel lab: the bot's computer docked beside the chat. It shows the same screen the
 * full-screen view would, from the same screen state; with the lab on it takes that view's place.
 */
export function ComputerDock({
  rpc,
  bot,
  controls,
  onComment,
  onClose,
  onCoversChat,
  onOverlays,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  bot: Bot;
  /** The shell's computer controls: the same screen state the full-screen view uses. */
  controls: {
    screenProps: {
      computer: ComputerStatus | null;
      embeddedScreenUrl: string | null;
      screenFrameKey?: string;
      heldScreen?: { url: string; key: string } | null;
      screenFrameRef: (frame: HTMLIFrameElement | null) => void;
      computerScreenError: ReactNode;
      computerBooting: ReactNode;
    };
    hasControl: boolean;
    openComputer: (botId: string) => unknown;
  };
  onComment: (files: File[]) => void;
  onClose: () => void;
  onCoversChat?: (covers: boolean) => void;
  onOverlays?: (overlays: boolean) => void;
}) {
  const { screenProps: screen, hasControl } = controls;
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const shared = hasControl && screen.computer?.controlMode === "shared";
  const { panelReady, pressKeys, capture } = useSharedScreen({
    rpc,
    botId: bot.id,
    frame,
    reporting: shared,
  });
  const browser = useBrowserState({
    rpc,
    botId: bot.id,
    enabled: screen.computer?.state === "running" && Boolean(screen.embeddedScreenUrl),
  });
  return (
    <ComputerSidePanel
      bot={bot}
      {...screen}
      hasControl={hasControl}
      browser={browser}
      panelReady={panelReady}
      pressKeys={pressKeys}
      browserActive={async () => {
        try {
          const now = await rpc.computer.browserState({ botId: bot.id });
          return now.available && now.window !== null;
        } catch {
          return false;
        }
      }}
      capture={capture}
      onComment={(comment: ScreenComment) => onComment(screenCommentFiles(comment))}
      onStart={() => void controls.openComputer(bot.id)}
      onClose={onClose}
      onFrame={setFrame}
      onCoversChat={onCoversChat}
      onOverlays={onOverlays}
    />
  );
}

/**
 * Whether the computer docks beside the chat (side panel lab) instead of covering it. Phones keep
 * the full-screen view, and so does teaching, whose recording chrome lives there. Lab off, it
 * never docks, and every computer view stays as it was.
 */
export function docksBesideChat(
  labs: readonly string[] | null | undefined,
  mobile: boolean,
  recording: boolean,
): boolean {
  return computerDocksBesideChat({ labs, mobile, recording });
}

export function computerDocksBesideChat(input: {
  labs: readonly string[] | null | undefined;
  mobile: boolean;
  recording: boolean;
}): boolean {
  return hasLab(input.labs, "side-panel") && !input.mobile && !input.recording;
}

/** Tools that use the bot's screen or browser; the panel opens when the bot starts one. */
export function usesComputerScreen(toolName: unknown): boolean {
  return typeof toolName === "string" && /^(browser_|computer_)/.test(toolName);
}

/**
 * Side panel lab: open the computer beside the chat when the bot starts using its screen or
 * browser in the open chat, once per run, and never again in a run where the person closed it.
 * It reads the shell's current state when an event comes, so it can be made before that state.
 */
export function useComputerAutoOpen(
  read: () => {
    enabled: boolean;
    activeBotId: string | undefined;
    computerOpen: boolean;
    open: (botId: string) => void;
  },
) {
  const handledRuns = useRef(new Set<string>());
  const readRef = useRef(read);
  readRef.current = read;
  return useCallback(
    (event: Pick<ProductEvent, "type" | "botId" | "payload" | "seq">, initialCursor: number) => {
      const { enabled, activeBotId, computerOpen, open } = readRef.current();
      // Only live events: a replay of an earlier run never opens anything.
      if (!enabled || event.seq <= initialCursor || event.type !== "agent.tool.called") return;
      if (!activeBotId || event.botId !== activeBotId) return;
      if (!usesComputerScreen(event.payload.name)) return;
      const runId = (event as { runId?: unknown }).runId;
      const runKey = typeof runId === "string" ? runId : `seq:${event.seq}`;
      if (handledRuns.current.has(runKey)) return;
      handledRuns.current.add(runKey);
      if (!computerOpen) open(activeBotId);
    },
    [],
  );
}

/** mod+shift+j toggles the computer beside the chat, as T3 Code's preview toggle does. */
export function useComputerToggleShortcut(enabled: boolean, toggle: () => void) {
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  useEventListener(enabled ? window : null, "keydown", (event: KeyboardEvent) => {
    if (event.defaultPrevented || isComposingKey(event)) return;
    const mod = navigator.platform.toLowerCase().includes("mac") ? event.metaKey : event.ctrlKey;
    if (!mod || !event.shiftKey || event.altKey || event.key.toLowerCase() !== "j") return;
    event.preventDefault();
    toggleRef.current();
  });
}

/** What the auto-open reads when an event comes; the shell fills it in once it knows. */
export type ComputerAutoOpenState = Parameters<typeof useComputerAutoOpen>[0] extends () => infer S
  ? S
  : never;
export const COMPUTER_AUTO_OPEN_OFF: ComputerAutoOpenState = {
  enabled: false,
  activeBotId: undefined,
  computerOpen: false,
  open: () => undefined,
};

/** The shell's event notifier, with live tool calls also opening the docked computer. */
export function useAutoOpenNotifier<
  E extends Pick<ProductEvent, "type" | "botId" | "payload" | "seq">,
  T,
  A extends unknown[],
  R,
>(
  notify: (event: E, threadId: T, initialCursor: number, ...rest: A) => R,
  state: { current: ComputerAutoOpenState },
) {
  const autoOpen = useComputerAutoOpen(() => state.current);
  return useCallback(
    (event: E, threadId: T, initialCursor: number, ...rest: A) => {
      autoOpen(event, initialCursor);
      return notify(event, threadId, initialCursor, ...rest);
    },
    [notify, autoOpen],
  );
}

/**
 * The docked computer's toggle for the chat header and mod+shift+j, and what the auto-open needs
 * from the shell. Off (lab off, phones, teaching, group chats) neither does anything.
 */
export function useDockedComputerToggle(input: {
  docked: boolean;
  botId: string | undefined;
  computerOpen: boolean;
  setComputerOpen: (open: boolean) => void;
  openComputer: (botId: string) => unknown;
  autoOpen: { current: ComputerAutoOpenState };
}) {
  const { docked, botId, computerOpen, setComputerOpen, openComputer } = input;
  input.autoOpen.current = {
    enabled: docked,
    activeBotId: botId,
    computerOpen,
    open: (id) => void openComputer(id),
  };
  const toggle = () => {
    if (computerOpen) setComputerOpen(false);
    else if (botId) void openComputer(botId);
  };
  useComputerToggleShortcut(docked && Boolean(botId), toggle);
  return docked ? { open: computerOpen, onToggle: toggle } : undefined;
}
