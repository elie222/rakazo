import { useLingui } from "@lingui/react/macro";
import type { CartItem } from "@rakazo/contracts";
import { chatThreadKey, composerDraftKey } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ShoppingCart } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import {
  createContext,
  Suspense,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { lazyOverlay } from "../../../components/ErrorBoundary";
import { IconTooltip } from "../../../components/IconTooltip";
import type { CartComposer } from "../../../lib/composer/cart-composer";
import type { ChatTarget } from "../../../lib/query/query";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

const ChatCartSheet = lazyOverlay(() =>
  import("./chat-cart-sheet").then((module) => module.ChatCartSheet),
);

type CartInput = { messageId: string; index: number; inCart: boolean };

const ChatCartContext = createContext<{
  items: readonly CartItem[];
  entry: (messageId: string, index: number) => CartItem | undefined;
  setItem?: (input: CartInput) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  checkout?: (items: readonly CartItem[]) => void;
  clear?: (only: string[]) => void;
} | null>(null);

export function ChatCartProvider({
  target,
  threadId,
  composer,
  children,
}: {
  target?: ChatTarget;
  threadId?: string;
  composer: RefObject<CartComposer | null>;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [open, show] = useState(false);
  const attempt = useRef(0);
  useLayoutEffect(
    () => () => {
      attempt.current++;
    },
    [],
  );
  function setOpen(next: boolean) {
    if (!next) attempt.current++;
    show(next);
  }
  const input = { ...target, expectedThreadId: threadId ?? "" };
  const read = queries.threads.cart.queryOptions({
    input,
    enabled: Boolean(target && threadId),
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });
  const { data, isSuccess } = useQuery(read);
  if (open && !data?.length) setOpen(false);
  const failed = t`Could not update the cart`;
  const save = useSave<CartInput>({
    save: ({ messageId, index }, rpc) => rpc.threads.addCartItem({ ...input, messageId, index }),
    stale: [read.queryKey],
    failed,
  });
  const clear = useSave<string[]>({
    save: (only, rpc) => rpc.threads.clearCart({ ...input, only }),
    stale: [read.queryKey],
    failed,
  });
  const draftKey =
    target &&
    (target.groupId ? composerDraftKey(target) : chatThreadKey(composerDraftKey(target), threadId));
  const checkout = useSave<readonly CartItem[]>({
    async save(shown, rpc) {
      if (!target || !threadId) return;
      const started = attempt.current;
      const { handOffCart } = await import("./cart-handoff");
      await handOffCart({
        rpc: rpc.threads,
        input: { ...target, expectedThreadId: threadId },
        shown,
        receiver: () => (composer.current?.draftKey === draftKey ? composer.current : null),
        cancelled: () => attempt.current !== started,
        close: () => setOpen(false),
      });
    },
    stale: [read.queryKey],
    failed,
  });
  const actions = useRef({ save: save.run, clear: clear.run, checkout: checkout.run });
  actions.current = { save: save.run, clear: clear.run, checkout: checkout.run };
  const writable = Boolean(
    isSuccess && target && threadId && !save.pending && !clear.pending && !checkout.pending,
  );
  const value = useMemo(() => {
    const items = data ?? [];
    const entries = new Map(items.map((entry) => [`${entry.messageId}:${entry.index}`, entry]));
    return {
      items,
      entry: (messageId: string, index: number) => entries.get(`${messageId}:${index}`),
      setItem: writable
        ? (input: CartInput) => {
            if (input.inCart) return actions.current.save(input);
            const entry = entries.get(`${input.messageId}:${input.index}`);
            if (entry) actions.current.clear([entry.entryId]);
          }
        : undefined,
      open,
      setOpen,
      clear: writable ? (only: string[]) => actions.current.clear(only) : undefined,
      checkout: writable
        ? (shown: readonly CartItem[]) => actions.current.checkout(shown)
        : undefined,
    };
  }, [data, writable, open]);
  return <ChatCartContext value={value}>{children}</ChatCartContext>;
}

export function useChatCart() {
  return useContext(ChatCartContext);
}

export function ChatCartButton() {
  const { t } = useLingui();
  const cart = useChatCart();
  const count = cart?.items.length ?? 0;
  if (!cart || count === 0) return null;
  const label = t`Cart (${count})`;
  return (
    <>
      <IconTooltip label={label}>
        <Button
          variant="floating"
          size="icon-lg"
          data-testid="chat-cart-button"
          aria-label={label}
          onClick={() => cart.setOpen(true)}
          className="app-no-drag relative"
        >
          <ShoppingCart strokeWidth={1.75} className="size-4.5" />
          <span
            aria-hidden="true"
            className="absolute -top-1 -right-1 grid h-4.5 min-w-4.5 place-items-center rounded-full bg-primary px-1 text-caption font-semibold text-primary-foreground tabular-nums"
          >
            {count}
          </span>
        </Button>
      </IconTooltip>
      {cart.open && (
        <Suspense fallback={null}>
          <ChatCartSheet onClose={() => cart.setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
