import { useLingui } from "@lingui/react/macro";
import type { CartItem } from "@rakazo/contracts";
import { productBuyText } from "@rakazo/i18n/product-buy";
import { createContext, useCallback, useContext, useMemo } from "react";
import { Alert } from "react-native";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { offerComposerText } from "../../lib/composer/composer-offer";
import { presentMessageActionSheet } from "../../lib/messages/message-action-sheet";
import { useResolvedAppearance } from "../../lib/native/native";
import { refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

type CartInput = { messageId: string; index: number; inCart: boolean };

/** Which product card items are in the chat's cart, and a way to change one. */
export const ThreadCartContext = createContext<{
  has: (messageId: string, index: number) => boolean;
  set?: (input: CartInput) => void;
} | null>(null);

export function useThreadCartItems() {
  return useContext(ThreadCartContext);
}

export function useThreadCart({
  target,
  enabled,
  focused,
  readOnly,
}: {
  target: { botId?: string; groupId?: string };
  enabled: boolean;
  focused: boolean;
  readOnly: boolean;
}) {
  const { t } = useLingui();
  const colorScheme = useResolvedAppearance();
  const read = rpcQuery("threads/cart", target);
  const { data } = useScreenQuery(read, { enabled });
  useSpaceChanges("cart", () => refreshRpcQueries("threads/cart"), enabled && focused);
  const onFailed = (error: Error) =>
    Alert.alert(t`Could not update the cart`, errorText(error, t`Try again.`));
  const save = useSave<CartInput>({
    save: (input, send) => send("threads/setCartItem", { ...target, ...input }),
    stale: [read.queryKey],
    onFailed,
  });
  const clear = useSave({
    save: (only: readonly CartItem[] | undefined, send) =>
      send("threads/clearCart", {
        ...target,
        ...(only ? { only: only.map(({ messageId, index }) => ({ messageId, index })) } : {}),
      }),
    stale: [read.queryKey],
    onFailed,
  });
  const writable = enabled && !readOnly && !save.pending && !clear.pending;
  const items: readonly CartItem[] = data ?? [];
  const keys = useMemo(
    () => new Set(items.map((entry) => `${entry.messageId}:${entry.index}`)),
    [items],
  );
  const show = useCallback(() => {
    const checkout = () => {
      const text = items.flatMap((entry) => productBuyText(entry.item) ?? []).join("\n");
      const key = target.groupId ?? target.botId;
      if (text && key) offerComposerText(key, text);
      clear.run(items);
    };
    presentMessageActionSheet({
      title: t`Cart (${items.length})`,
      colorScheme,
      cancel: t`Cancel`,
      more: t`More`,
      actions: [
        { text: t`Checkout`, onPress: checkout },
        ...items.map((entry) => ({
          text: t`Remove ${entry.item.title}`,
          onPress: () =>
            save.run({ messageId: entry.messageId, index: entry.index, inCart: false }),
        })),
        { text: t`Clear cart`, onPress: () => clear.run(undefined) },
      ],
    });
  }, [clear, colorScheme, items, save, t, target]);
  const canSet = Boolean(data) && writable;
  const saveItem = save.run;
  const context = useMemo(
    () => ({
      has: (messageId: string, index: number) => keys.has(`${messageId}:${index}`),
      set: canSet ? saveItem : undefined,
    }),
    [keys, canSet, saveItem],
  );
  return {
    context,
    show: writable && items.length ? show : undefined,
    count: items.length,
  };
}
