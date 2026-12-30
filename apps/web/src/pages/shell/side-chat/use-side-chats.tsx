import { Trans, useLingui } from "@lingui/react/macro";
import { isDurableMessage } from "@rakazo/core";
import { Button, toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import type { useTranscriptView } from "../chat/use-transcript-view";
import type { Panel } from "../right-panel-state";

type SideChatSelection = {
  threadId: string;
  sideThreadId: string;
};

export function useSideChats(
  rpc: ReturnType<typeof createSpaceRpc>,
  userId: string | undefined,
  view: ReturnType<typeof useTranscriptView>,
  setPanel: (panel: Panel) => void,
) {
  const { t } = useLingui();
  const { botId, threadId } = view.activeSnapshot?.groupId ? {} : (view.activeSnapshot ?? {});
  const messageId = view.transcript.messages.findLast(isDurableMessage)?.id;
  const [selection, select] = useState<SideChatSelection>();
  const { data: receipts, refetch } = useQuery({
    queryKey: ["side-chats", userId, botId, threadId],
    enabled: Boolean(botId && threadId),
    queryFn: () => rpc.threads.sideChats({ botId: botId! }),
  });
  const pending = useRef<object | null>(null);
  useLayoutEffect(() => {
    return () => {
      pending.current = null;
    };
  }, [botId, threadId]);
  const show = useCallback(
    (next: SideChatSelection) => {
      pending.current = null;
      select(next);
      setPanel("side-chat");
    },
    [setPanel],
  );
  const receiptsByMessage = useMemo(() => {
    const links = new Map<string, React.ReactNode[]>();
    if (threadId && botId) {
      for (const chat of receipts ?? []) {
        const rows = links.get(chat.messageId) ?? [];
        rows.push(
          <Button
            key={chat.id}
            variant="ghost"
            size="sm"
            className="max-w-full text-muted-foreground"
            onClick={() => show({ threadId, sideThreadId: chat.id })}
          >
            <Trans>Side chat</Trans>
            <span className="truncate">{chat.question}</span>
            <span aria-hidden>›</span>
          </Button>,
        );
        links.set(chat.messageId, rows);
      }
    }
    return links;
  }, [threadId, botId, receipts, show]);
  return {
    receipts: receiptsByMessage,
    panel: (
      options: Pick<
        import("./side-chat-panel").SideChatProps,
        "composerOptions" | "composerProps" | "transcriptProps"
      >,
    ) =>
      botId && selection && selection.threadId === threadId
        ? { ...options, sideThreadId: selection.sideThreadId, onSaved: refetch }
        : undefined,
    start:
      botId && threadId && messageId
        ? async (question: string, clientNonce?: string) => {
            try {
              const request = {};
              pending.current = request;
              const { id } = await rpc.threads.startSideChat({ botId, messageId, clientNonce });
              if (pending.current === request) show({ threadId, sideThreadId: id });
              if (question) {
                await rpc.threads.send({
                  botId,
                  sideThreadId: id,
                  expectedThreadId: id,
                  text: question,
                  clientNonce,
                });
                void refetch();
              }
              return true;
            } catch (error) {
              toast.error(errorText(error, t`Couldn’t start the side chat.`));
              return false;
            }
          }
        : undefined,
  };
}
