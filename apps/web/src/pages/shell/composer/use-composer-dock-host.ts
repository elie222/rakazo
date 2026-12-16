import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePageSession } from "../../../lib/pages/pages";

const noDockState = { node: null, page: null };
export const noDock = { subscribe: () => () => {}, get: () => noDockState };

/**
 * Keeps one stable DOM host for the composer as it moves between the chat and an open page dock,
 * preserving focus, chips, and dictation across the move.
 */
export function useComposerDockHost() {
  const dock = usePageSession()?.dock ?? noDock;
  const { node: dockNode } = useSyncExternalStore(dock.subscribe, dock.get);
  const [host] = useState(() => {
    const element = document.createElement("div");
    element.style.display = "contents";
    return element;
  });
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const target = dockNode ?? slot.current;
    if (!target || host.parentNode === target) return;
    const focused = host.contains(document.activeElement) ? document.activeElement : null;
    target.append(host);
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }, [dockNode, host]);
  useEffect(() => () => host.remove(), [host]);
  return { slot, host, docked: dockNode !== null };
}
