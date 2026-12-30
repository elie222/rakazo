import { useLingui } from "@lingui/react/macro";
import { isDurableMessage, newClientId } from "@rakazo/core";
import { useRouter } from "expo-router";
import { useMemo, useRef } from "react";
import { Alert, Pressable, Text } from "react-native";

import { errorText } from "../../lib/api/user-error";
import { useMobileTokens } from "../../lib/native/native";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

export function useSideChats(botId: string | undefined, messages: readonly { id: string }[]) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const router = useRouter();
  const messageId = messages.findLast(isDurableMessage)?.id;
  const { data } = useScreenQuery(rpcQuery("threads/sideChats", { botId: botId ?? "" }), {
    enabled: Boolean(botId),
    focusStaleTime: 30_000,
  });
  const receipts = useMemo(() => {
    const rows = new Map<string, React.ReactNode[]>();
    if (botId)
      for (const chat of data ?? []) {
        const links = rows.get(chat.messageId) ?? [];
        links.push(
          <Pressable
            key={chat.id}
            accessibilityRole="button"
            onPress={() =>
              router.push({ pathname: "/thread", params: { botId, sideThreadId: chat.id } })
            }
            style={{
              paddingVertical: 12,
              paddingHorizontal: 16,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
            }}
          >
            <Text style={{ color: tokens.mutedForeground }}>{t`Side chat`}</Text>
            <Text numberOfLines={1} style={{ color: tokens.foreground, flexShrink: 1 }}>
              {chat.question}
            </Text>
            <Text accessibilityElementsHidden style={{ color: tokens.mutedForeground }}>
              ›
            </Text>
          </Pressable>,
        );
        rows.set(chat.messageId, links);
      }
    return rows;
  }, [botId, data, router, t, tokens]);
  const retry = useRef<{ question: string; nonce: string } | null>(null);
  const create = useSave({
    sensitive: true,
    save: async ({ question }: { question: string; onSent?: () => void }, send) => {
      const clientNonce =
        retry.current?.question === question ? retry.current.nonce : newClientId();
      retry.current = { question, nonce: clientNonce };
      const { id } = await send("threads/startSideChat", {
        botId: botId!,
        messageId: messageId!,
        clientNonce,
      });
      if (question)
        await send("threads/send", {
          botId: botId!,
          sideThreadId: id,
          expectedThreadId: id,
          text: question,
          clientNonce,
        });
      return id;
    },
    onSaved: (id, input) => {
      retry.current = null;
      input.onSent?.();
      router.push({ pathname: "/thread", params: { botId, sideThreadId: id } });
    },
    onFailed: (error) => Alert.alert(t`Couldn’t start the side chat.`, errorText(error)),
  });
  return {
    receipts,
    start:
      botId && messageId
        ? (question: string, onSent?: () => void) => create.run({ question, onSent })
        : undefined,
  };
}
