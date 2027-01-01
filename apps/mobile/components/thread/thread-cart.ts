import { useLingui } from "@lingui/react/macro";
import { flatProductText } from "@rakazo/core";
import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { Alert } from "react-native";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import type { cartComposer } from "../../lib/composer/cart-composer";
import { handOffCart } from "../../lib/composer/cart-composer";
import { presentMessageActionSheet } from "../../lib/messages/message-action-sheet";
import { useResolvedAppearance } from "../../lib/native/native";
import { assertSpaceScope, refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import type { CartInput } from "./thread-cart-context";

type CartAction = CartInput | { checkout: string[] } | { clear: string[] };
type CheckoutComposer = (threadId: string) => ReturnType<typeof cartComposer> | undefined;

export function useThreadCart({
  target,
  expectedThreadId,
  focused,
  readOnly,
  checkoutComposer,
}: {
  target: { botId?: string; groupId?: string; sideThreadId?: string };
  expectedThreadId?: string;
  focused: boolean;
  readOnly: boolean;
  checkoutComposer?: CheckoutComposer;
}) {
  const { t } = useLingui();
  const colorScheme = useResolvedAppearance();
  const input = { ...target, expectedThreadId: expectedThreadId ?? "" };
  const read = rpcQuery("threads/cart", input);
  const enabled = Boolean(expectedThreadId);
  const { data } = useScreenQuery(read, { enabled, focusStaleTime: 30_000 });
  useSpaceChanges("cart", () => refreshRpcQueries("threads/cart"), enabled && focused);

  // Native action sheets retain their callbacks after navigation, mode switches and blur.
  const scope = JSON.stringify(read.queryKey);
  const visit = useMemo(() => ({}), [scope, focused, readOnly]);
  const live = useRef<{ visit: object; checkoutComposer?: CheckoutComposer } | null>(null);
  useLayoutEffect(() => {
    live.current = enabled && focused && !readOnly ? { visit, checkoutComposer } : null;
    return () => {
      live.current = null;
    };
  }, [visit, checkoutComposer, enabled, focused, readOnly]);

  const save = useSave<CartAction>({
    save: async (action, send) => {
      if (live.current?.visit !== visit) return;
      if ("inCart" in action) {
        await send("threads/addCartItem", {
          ...input,
          messageId: action.messageId,
          index: action.index,
        });
        return;
      }
      let only: string[];
      if ("checkout" in action) {
        only = await handOffCart(
          action.checkout,
          (checkout) => send("threads/cart", { ...input, checkout }),
          () => {
            assertSpaceScope(read.queryKey);
            return live.current?.visit === visit
              ? live.current.checkoutComposer?.(input.expectedThreadId)
              : undefined;
          },
        );
        if (!only.length) return;
      } else {
        only = action.clear;
      }
      await send("threads/clearCart", { ...input, only });
    },
    stale: [read.queryKey],
    onFailed: (error) => {
      if (live.current?.visit === visit)
        Alert.alert(t`Could not update the cart`, errorText(error, t`Try again.`));
    },
  });
  const writable = enabled && focused && !readOnly && !save.pending;
  const entries = useMemo(
    () => new Map(data?.map(({ messageId, index, entryId }) => [`${messageId}:${index}`, entryId])),
    [data],
  );
  const entryId = useCallback(
    (messageId: string, index: number) => entries.get(`${messageId}:${index}`),
    [entries],
  );
  const saveRun = save.run;
  const checkout = useCallback((ids: string[]) => saveRun({ checkout: ids }), [saveRun]);
  const hasCheckoutComposer = Boolean(checkoutComposer);
  const context = useMemo(
    () =>
      enabled && data
        ? {
            entryId,
            buy: writable && hasCheckoutComposer ? (id: string) => checkout([id]) : undefined,
            set: writable
              ? (item: CartInput) => {
                  const id = entryId(item.messageId, item.index);
                  if (item.inCart) saveRun(item);
                  else if (id) saveRun({ clear: [id] });
                }
              : undefined,
          }
        : null,
    [enabled, data, entryId, writable, hasCheckoutComposer, checkout, saveRun],
  );
  function show() {
    if (!data?.length) return;
    const title = t`Cart (${data.length})`;
    const labels = data.map(({ item }) => {
      const title = flatProductText(item.title) ?? item.title;
      const variant = flatProductText(item.variant);
      return variant ? t`${title} (${variant})` : title;
    });
    if (!writable) {
      Alert.alert(title, labels.join("\n"));
      return;
    }
    const ids = data.map((entry) => entry.entryId);
    presentMessageActionSheet({
      title,
      colorScheme,
      cancel: t`Cancel`,
      more: t`More`,
      actions: [
        ...(checkoutComposer ? [{ text: t`Checkout`, onPress: () => checkout(ids) }] : []),
        ...data.map((entry, i) => ({
          text: t`Remove ${labels[i]}`,
          onPress: () => save.run({ clear: [entry.entryId] }),
        })),
        { text: t`Clear cart`, onPress: () => save.run({ clear: ids }) },
      ],
    });
  }
  return {
    context,
    show: enabled && data?.length ? show : undefined,
    count: data?.length ?? 0,
  };
}
