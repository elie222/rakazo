import type { ThreadSnapshot } from "@rakazo/contracts";
import { foldPeerReplies } from "@rakazo/core";
import type { ComponentProps } from "react";
import { memo, useMemo, useSyncExternalStore } from "react";
import { Transcript } from "./transcript";

export type { Transcript };

type LiveTranscriptProps = ComponentProps<typeof Transcript> & {
  thread: {
    subscribeLive: (listener: () => void) => () => void;
    getLiveSnapshot: () => ThreadSnapshot | null;
  };
  coarseSnapshot: ThreadSnapshot | null;
  inChain: boolean;
};

const NO_LIVE_UPDATES = () => () => {};

/**
 * Isolates 60fps streaming progress updates to the transcript subtree so the
 * surrounding shell does not re-render on every `thread.progress` frame.
 */
export const LiveTranscript = memo(function LiveTranscript({
  thread,
  coarseSnapshot,
  inChain,
  ...transcriptProps
}: LiveTranscriptProps) {
  // The reply thread view is built from React state, which skips progress while anyone subscribes.
  const liveSnapshot = useSyncExternalStore(
    inChain ? NO_LIVE_UPDATES : thread.subscribeLive,
    thread.getLiveSnapshot,
  );
  const useLive =
    !inChain &&
    liveSnapshot !== null &&
    liveSnapshot !== coarseSnapshot &&
    liveSnapshot.threadId === coarseSnapshot?.threadId &&
    liveSnapshot.messages !== coarseSnapshot?.messages;
  const liveMessages = useLive ? liveSnapshot.messages : null;
  const liveTranscript = useMemo(
    () => (liveMessages ? foldPeerReplies(liveMessages, { includePeerReceipts: true }) : null),
    [liveMessages],
  );
  return (
    <Transcript {...transcriptProps} transcript={liveTranscript ?? transcriptProps.transcript} />
  );
});
