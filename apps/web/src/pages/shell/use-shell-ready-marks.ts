import { useLayoutEffect } from "react";
import { markAfterPaint, markOnce } from "../../lib/platform/performance";
import { markShellReady } from "./space-switch";

/** Marks the shell's first bots, thread and ready paint, and ends a space switch once it is ready. */
export function useShellReadyMarks({
  botsLoaded,
  active,
  snapshotBotId,
  ready,
}: {
  botsLoaded: boolean;
  active: { id: string } | undefined;
  /** The bot whose thread was read last. */
  snapshotBotId: string | undefined;
  ready: boolean;
}) {
  const threadReady = Boolean(active && snapshotBotId === active.id);
  useLayoutEffect(() => {
    if (!botsLoaded) return;
    markOnce("rk:renderer:bots-committed");
    return markAfterPaint("rk:renderer:bots-painted");
  }, [botsLoaded]);
  useLayoutEffect(() => {
    if (!threadReady) return;
    markOnce("rk:renderer:thread-committed");
    return markAfterPaint("rk:renderer:thread-painted");
  }, [threadReady]);
  useLayoutEffect(() => {
    if (!ready) return;
    markShellReady();
    markOnce("rk:renderer:shell-ready");
    return markAfterPaint("rk:renderer:shell-painted");
  }, [ready]);
}
