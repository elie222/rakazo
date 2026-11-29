import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { ComputerBrowserState } from "@rakazo/contracts";
import { SHARED_CONTROL_REPORT_MS } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback, useEffect, useRef, useState } from "react";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { useEventListener } from "../../../lib/use-event-listener";

type Rpc = ReturnType<typeof createSpaceRpc>;

/** A key the side panel presses on the bot's screen, as a DOM KeyboardEvent names it. */
export type ScreenKey =
  | { key: string; code?: string; ctrl?: boolean; alt?: boolean; shift?: boolean }
  | { text: string };

/** A part of the screen, as fractions of its width and height. */
export type ScreenRegion = { x: number; y: number; width: number; height: number };

/**
 * Throttles input reports: the first input after a quiet spell goes out at once, so the bot backs
 * off within one action; later ones at most once per interval, which keeps the server's few-second
 * window open while the person keeps going.
 */
export function createActivityReporter(
  send: () => void,
  intervalMs = SHARED_CONTROL_REPORT_MS,
  now: () => number = Date.now,
) {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    const at = now();
    if (at - last < intervalMs) return false;
    last = at;
    send();
    return true;
  };
}

/**
 * Side panel lab: what a driving screen page says back. The page (the noVNC shim) reports that
 * the person used it, never what they typed; it also takes the panel's keys and crops stills.
 */
export function useSharedScreen({
  rpc,
  botId,
  frame,
  reporting,
}: {
  rpc: Rpc;
  botId: string | undefined;
  frame: HTMLIFrameElement | null;
  /** Input counts only while this person holds the screen in shared mode. */
  reporting: boolean;
}) {
  const [panelReady, setPanelReady] = useState(false);
  const captures = useRef(new Map<string, (image: string | null) => void>());
  const reportingRef = useRef(reporting);
  reportingRef.current = reporting;
  const botRef = useRef(botId);
  botRef.current = botId;
  const report = useRef(
    createActivityReporter(() => {
      const id = botRef.current;
      if (!id || !reportingRef.current) return;
      void bestEffort("report side panel input", rpc.computer.activity({ botId: id }));
    }),
  );

  const [helloAsks, setHelloAsks] = useState(0);
  useEffect(() => {
    setPanelReady(false);
    setHelloAsks(0);
  }, [frame]);
  useEventListener(frame ? window : null, "message", (event: MessageEvent) => {
    if (!frame || event.source !== frame.contentWindow) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return;
    if (data.rakazoScreenPanel === true) setPanelReady(true);
    else if (data.rakazoScreenInput === true) report.current();
    else if (data.rakazoScreenCaptured && typeof data.rakazoScreenCaptured === "object") {
      const { id, image } = data.rakazoScreenCaptured as { id?: unknown; image?: unknown };
      if (typeof id !== "string") return;
      const resolve = captures.current.get(id);
      captures.current.delete(id);
      resolve?.(typeof image === "string" && image.startsWith("data:image/") ? image : null);
    }
  });
  // A driving screen page answers this; a watch-only or older one stays silent.
  const hello = () => frame?.contentWindow?.postMessage({ rakazoScreenPanelHello: true }, "*");
  useEffect(() => {
    if (frame) frame.contentWindow?.postMessage({ rakazoScreenPanelHello: true }, "*");
  }, [frame]);
  useEventListener(frame, "load", hello);
  // The page may still be starting when it loads; ask again each second for a little while.
  useTimeout(
    () => {
      hello();
      setHelloAsks((asks) => asks + 1);
    },
    frame && !panelReady && helloAsks < 10 ? 1_000 : null,
    helloAsks,
  );

  const pressKeys = useCallback(
    (keys: ScreenKey[]) => {
      if (!frame?.contentWindow || !panelReady) return false;
      frame.contentWindow.postMessage({ rakazoScreenKeys: keys }, "*");
      // The page reports these as input too; saying so here as well covers a slow page.
      report.current();
      return true;
    },
    [frame, panelReady],
  );

  const capture = useCallback(
    (region: ScreenRegion, timeoutMs = 2_000) =>
      new Promise<string | null>((resolve) => {
        if (!frame?.contentWindow || !panelReady) return resolve(null);
        const id = Math.random().toString(36).slice(2, 12);
        // A page that never answers gives no still; whichever comes first settles it.
        const expiry = AbortSignal.timeout(timeoutMs);
        expiry.onabort = () => {
          if (captures.current.delete(id)) resolve(null);
        };
        captures.current.set(id, (image) => {
          expiry.onabort = null;
          resolve(image);
        });
        frame.contentWindow.postMessage({ rakazoScreenCapture: { id, ...region } }, "*");
      }),
    [frame, panelReady],
  );

  return { panelReady, pressKeys, capture };
}

const BROWSER_STATE_POLL_MS = 2_000;
const BROWSER_STATE_MAX_BACKOFF_MS = 30_000;

/**
 * Side panel lab: the bot's browser tabs and window, read only while the panel shows and the page
 * is visible, every couple of seconds, backing off when reads fail.
 */
export function useBrowserState({
  rpc,
  botId,
  enabled,
  pollMs = BROWSER_STATE_POLL_MS,
}: {
  rpc: Rpc;
  botId: string | undefined;
  enabled: boolean;
  pollMs?: number;
}): ComputerBrowserState | null {
  const [state, setState] = useState<ComputerBrowserState | null>(null);
  const [delay, setDelay] = useState(pollMs);
  const [round, setRound] = useState(0);
  const target = enabled && botId ? botId : undefined;
  // Answers for an earlier bot, or from before the panel closed, are dropped.
  const current = useRef(target);
  current.current = target;
  const read = async (id: string) => {
    if (document.visibilityState === "visible") {
      try {
        const next = await rpc.computer.browserState({ botId: id });
        if (current.current !== id) return;
        setState(next);
        setDelay(pollMs);
      } catch {
        if (current.current !== id) return;
        setDelay((last) => Math.min(BROWSER_STATE_MAX_BACKOFF_MS, last * 2));
      }
    }
    if (current.current === id) setRound((n) => n + 1);
  };
  useEffect(() => {
    setState(null);
    setDelay(pollMs);
    if (target) void read(target);
  }, [target, pollMs]);
  useTimeout(() => target && void read(target), target ? delay : null, round);
  return state;
}

/**
 * Where to put a screen frame so only the browser window shows, filling the panel's width or
 * height. Null shows the whole desktop.
 */
export function browserCrop(
  state: Pick<ComputerBrowserState, "window" | "screen"> | null,
  box: { width: number; height: number },
): { left: number; top: number; width: number; height: number; scale: number } | null {
  const win = state?.window;
  const screen = state?.screen;
  if (!win || !screen || box.width <= 0 || box.height <= 0) return null;
  if (win.width <= 0 || win.height <= 0 || screen.width <= 0 || screen.height <= 0) return null;
  // A window that fills (nearly) the screen gains nothing from cropping.
  if (win.width >= screen.width * 0.97 && win.height >= screen.height * 0.97) return null;
  const x = Math.max(0, win.x);
  const y = Math.max(0, win.y);
  const w = Math.min(win.width, screen.width - x);
  const h = Math.min(win.height, screen.height - y);
  if (w <= 0 || h <= 0) return null;
  const scale = Math.min(box.width / w, box.height / h);
  return {
    left: -x * scale,
    top: -y * scale,
    width: screen.width * scale,
    height: screen.height * scale,
    scale,
  };
}
