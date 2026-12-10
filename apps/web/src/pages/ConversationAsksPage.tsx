import { useLingui } from "@lingui/react/macro";
import type { LoginFieldInput, MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { EXTERNAL_CONVERSATION_CARD_PARAM, PAGE_WEB_APP_SPACE_PARAM } from "@rakazo/contracts";
import { followStream } from "@rakazo/core";
import { buttonVariants } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft } from "lucide-react";
import { useEffect } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { AskCard } from "../components/messages/AskCard";
import { McpAppCard } from "../components/messages/McpAppCard";
import { PageLoading } from "../components/PageLoading";
import { WindowChrome } from "../components/WindowChrome";
import { useSpaceQueries } from "../lib/query/query";
import { SpaceRpcProvider, useSpaceRpc } from "../lib/query/space-rpc";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;
type AppBlock = Extract<MessageBlock, { kind: "app" }>;

/**
 * What a team-chat conversation's runs wait on, answered here by the member who linked it, and
 * the connected app's card a reply's link names, which the chat app could not show.
 */
export default function ConversationAsksPage() {
  const { conversationId = "" } = useParams();
  const [searchParams] = useSearchParams();
  const spaceId = searchParams.get(PAGE_WEB_APP_SPACE_PARAM) ?? undefined;
  const cardMessageId = searchParams.get(EXTERNAL_CONVERSATION_CARD_PARAM) ?? undefined;
  return (
    <SpaceRpcProvider spaceId={spaceId}>
      <ConversationAsks
        key={`${conversationId}:${spaceId ?? ""}:${cardMessageId ?? ""}`}
        conversationId={conversationId}
        cardMessageId={cardMessageId}
      />
    </SpaceRpcProvider>
  );
}

function ConversationAsks({
  conversationId,
  cardMessageId,
}: {
  conversationId: string;
  cardMessageId: string | undefined;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const rpc = useSpaceRpc();
  const asks = useQuery({
    ...queries.externalConversations.asks.queryOptions({
      input: { externalConversationId: conversationId },
    }),
    refetchOnWindowFocus: "always",
  });
  const card = useQuery({
    ...queries.externalConversations.card.queryOptions({
      input: { externalConversationId: conversationId, messageId: cardMessageId ?? "" },
    }),
    enabled: Boolean(cardMessageId),
  });
  const botId = card.data?.botId;
  const apps = botId
    ? (card.data?.blocks ?? []).filter((block): block is AppBlock => block.kind === "app")
    : [];
  const cardUnavailable = (
    <p role="alert" className="text-body text-muted-foreground">
      {t`This card isn't available.`}
    </p>
  );
  const subscribe = queries.notifications.subscribe.call;
  const { refetch } = asks;
  useEffect(
    () =>
      followStream(
        (signal) => subscribe(undefined, { signal }),
        (frame) => {
          if (frame.type === "runs") void refetch();
        },
      ),
    [subscribe, refetch],
  );
  const answer = async (
    message: ThreadMessage,
    input: { answer: string; fields?: LoginFieldInput[]; remember?: false; dismiss?: true },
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
          ) : (
            <>
              {botId &&
                apps.map((block) => (
                  <McpAppCard
                    key={block.artifactId}
                    block={block}
                    target={{ botId }}
                    suggestsMessages={false}
                    unavailable={cardUnavailable}
                  />
                ))}
              {card.isError ? cardUnavailable : null}
              {cards.length === 0 && apps.length === 0 && !card.isLoading ? (
                <p className="text-body text-muted-foreground">{t`Nothing is waiting on you here.`}</p>
              ) : null}
              {cards.map(({ message, block, key }) => (
                <AskCard
                  key={key}
                  block={block}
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
              ))}
            </>
          )}
        </main>
      )}
    </div>
  );
}
