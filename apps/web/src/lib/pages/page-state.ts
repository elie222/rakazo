import type { PageStateSave } from "@autobots/chat-ui/page-state";
import {
  pageStateRetryable,
  usePageStateQueue,
  withSavedValues,
} from "@autobots/chat-ui/page-state";
import type { PageState } from "@autobots/contracts";
import type { QueryKey } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useSave } from "../query/query";
import { useEventListener } from "../use-event-listener";

/** Saves what the reader set on a page and keeps the page read at `read` showing it. */
export function usePageStateSaver(pageId: string, read: QueryKey) {
  const queryClient = useQueryClient();
  const queue = usePageStateQueue(pageId, (save) => saver.run(save));
  const saver = useSave({
    save: (input: PageStateSave, rpc) => rpc.pageReviews.saveState(input),
    onSaved: (_, input) => {
      queryClient.setQueryData<{ readerState?: PageState }>(read, (cached) =>
        withSavedValues(cached, input.values),
      );
      queue.saved();
    },
    onFailed: (error, input) => queue.failed(input, error),
  });
  const failed =
    saver.error !== null &&
    !saver.pending &&
    saver.input?.pageId === pageId &&
    pageStateRetryable(saver.error);
  useEventListener(failed ? window : null, "focus", queue.retry);
  useEventListener(failed ? window : null, "online", queue.retry);
  return { save: queue.save, failed };
}
