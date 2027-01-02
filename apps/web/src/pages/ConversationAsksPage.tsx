import { useLingui } from "@lingui/react/macro";
import type { CardAnswer, LoginFieldInput, MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { PAGE_WEB_APP_SPACE_PARAM } from "@rakazo/contracts";
import { followStream } from "@rakazo/core";
import { buttonVariants } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft } from "lucide-react";
import { useEffect } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { AskCard } from "../components/messages/AskCard";
import { LazyOutgoingDraftCard } from "../components/messages/LazyOutgoingDraftCard";
import { PageLoading } from "../components/PageLoading";
import { WindowChrome } from "../components/WindowChrome";
import { askDraftKey } from "../lib/composer/composer-draft";
import { useSpaceQueries } from "../lib/query/query";
import { SpaceRpcProvider, useSpaceRpc } from "../lib/query/space-rpc";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

/** What a team-chat conversation's runs wait on, answered here by the member who linked it. */
export default function ConversationAsksPage() {
  const { conversationId = "" } = useParams();
  const [searchParams] = useSearchParams();
  const spaceId = searchParams.get(PAGE_WEB_APP_SPACE_PARAM) ?? undefined;
  return (
    <SpaceRpcProvider spaceId={spaceId}>
      <ConversationAsks
        key={`${conversationId}:${spaceId ?? ""}`}
        conversationId={conversationId}
      />
    </SpaceRpcProvider>
  );
}

function ConversationAsks({ conversationId }: { conversationId: string }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const rpc = useSpaceRpc();
  const asks = useQuery({
    ...queries.externalConversations.asks.queryOptions({
      input: { externalConversationId: conversationId },
    }),
    refetchOnWindowFocus: "always",
  });
  const { refetch, isPending } = asks;
  useEffect(() => {
    // Each stream opens with a runs signal. During the first read, refetch would join it.
    if (isPending) return;
    return followStream(
      (signal) => queries.notifications.subscribe.call(undefined, { signal }),
      (frame) => {
        if (frame.type === "runs") void refetch();
      },
    );
  }, [queries, refetch, isPending]);
  const answer = async (
    message: ThreadMessage,
    input: {
      answer: CardAnswer["answer"];
      fields?: LoginFieldInput[];
      remember?: false;
      dismiss?: true;
    },
  ) => {
    await rpc.externalConversations.answer({
      externalConversationId: conversationId,
      runId: message.runId ?? "",
      messageId: message.id,
      ...input,
    });
    await refetch();
  };
  const cards = (asks.data?.messages ?? []).flatMap((message) =>
    message.blocks
      .filter((block): block is AskBlock => block.kind === "ask" && block.status !== "answered")
      .map((block, index) => ({ message, block, key: `${message.id}:${index}` })),
  );
  return (
    <div className="flex h-dvh min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <WindowChrome />
      <header className="flex items-center gap-3 border-b px-4 py-3">
        <Link
          to="/app"
          className={buttonVariants({ variant: "ghost", size: "icon" })}
          aria-label={t`Back`}
        >
          <ChevronLeft />
        </Link>
        <h1 className="flex-1 truncate font-medium">{asks.data?.title}</h1>
      </header>
      {asks.isPending ? (
        <PageLoading />
      ) : (
        <main className="mx-auto flex w-full max-w-2xl min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
          {asks.isError ? (
            <p role="alert" className="text-body text-muted-foreground">
              {t`This conversation isn't available.`}
            </p>
          ) : cards.length === 0 ? (
            <p className="text-body text-muted-foreground">{t`Nothing is waiting on you here.`}</p>
          ) : (
            cards.map(({ message, block, key }) =>
              block.outgoingDraft ? (
                <LazyOutgoingDraftCard
                  key={key}
                  block={block}
                  canAnswer
                  onAnswer={(text) => answer(message, { answer: text })}
                />
              ) : (
                <AskCard
                  key={key}
                  block={block}
                  draftKey={message.botId && askDraftKey({ botId: message.botId }, message.id)}
                  canAnswer
                  canDismiss
                  rpc={rpc}
                  onAnswer={(text, fields, remember) =>
                    answer(message, {
                      answer: text,
                      ...(fields ? { fields } : {}),
                      ...(remember === false ? { remember } : {}),
                    })
                  }
                  onDismiss={() => answer(message, { answer: "", dismiss: true })}
                />
              ),
            )
          )}
        </main>
      )}
    </div>
  );
}
