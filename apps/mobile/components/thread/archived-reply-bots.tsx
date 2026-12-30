import type { ReactNode } from "react";
import { useMemo } from "react";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { ArchivedReplyBots } from "../../lib/messages/message-mentions";
import { replyMayTagBots } from "../../lib/messages/message-presentation";
import { rpcQuery } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

/** Loads archived bot names only for a chat whose replies may tag bots. */
export function ArchivedReplyBotsProvider({
  messages,
  children,
}: {
  messages: readonly MobileMessage[];
  children: ReactNode;
}) {
  const enabled = useMemo(() => messages.some(replyMayTagBots), [messages]);
  const archived = useScreenQuery(rpcQuery("bots/listArchived"), { enabled }).data;
  return <ArchivedReplyBots value={archived ?? null}>{children}</ArchivedReplyBots>;
}
