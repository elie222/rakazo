import { Trans, useLingui } from "@lingui/react/macro";
import { useLinkPrompt } from "@rakazo/chat-ui/web";
import type { CartItem, ProductItem } from "@rakazo/contracts";
import { composerDraftKey, productLinkHref, productStoreName } from "@rakazo/core";
import { productBuyText } from "@rakazo/i18n/product-buy";
import { Button, Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ShoppingCart, X } from "lucide-react";
import type { ReactNode } from "react";
import { createContext, useContext, useMemo, useRef, useState } from "react";
import { IconTooltip } from "../../../components/IconTooltip";
import { offerComposerText } from "../../../lib/composer/composer-draft";
import type { ChatTarget } from "../../../lib/query/query";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

type CartInput = { messageId: string; index: number; inCart: boolean };

const ChatCartContext = createContext<{
  items: readonly CartItem[];
  has: (messageId: string, index: number) => boolean;
  setItem?: (input: CartInput) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  checkout?: () => void;
  clear?: () => void;
} | null>(null);

export function ChatCartProvider({
  target,
  children,
}: {
  target?: ChatTarget;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [open, setOpen] = useState(false);
  const read = queries.threads.cart.queryOptions({
    input: target ?? {},
    enabled: Boolean(target),
    refetchOnWindowFocus: "always",
  });
  const { data } = useQuery(read);
  const failed = t`Could not update the cart`;
  const save = useSave<CartInput>({
    save: (input, rpc) => rpc.threads.setCartItem({ ...target, ...input }),
    stale: [read.queryKey],
    failed,
  });
  const clear = useSave({
    save: (only: readonly CartItem[] | undefined, rpc) =>
      rpc.threads.clearCart({
        ...target,
        ...(only ? { only: only.map(({ messageId, index }) => ({ messageId, index })) } : {}),
      }),
    stale: [read.queryKey],
    failed,
  });
  const actions = useRef({ save: save.run, clear: clear.run });
  actions.current = { save: save.run, clear: clear.run };
  const busy = save.pending || clear.pending;
  const value = useMemo(() => {
    const items = data ?? [];
    const keys = new Set(items.map((entry) => `${entry.messageId}:${entry.index}`));
    const writable = Boolean(data && target && !busy);
    return {
      items,
      has: (messageId: string, index: number) => keys.has(`${messageId}:${index}`),
      setItem: writable ? (input: CartInput) => actions.current.save(input) : undefined,
      open: open && items.length > 0,
      setOpen,
      clear: writable ? () => actions.current.clear(undefined) : undefined,
      checkout:
        writable && target
          ? () => {
              const text = items.flatMap((entry) => productBuyText(entry.item) ?? []).join("\n");
              if (text) offerComposerText(composerDraftKey(target), text);
              setOpen(false);
              actions.current.clear(items);
            }
          : undefined,
    };
  }, [data, target, busy, open]);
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
      <ChatCartSheet />
    </>
  );
}

function ChatCartSheet() {
  const cart = useChatCart();
  if (!cart) return null;
  return (
    <Sheet open={cart.open} onOpenChange={cart.setOpen}>
      <SheetContent side="right" data-testid="chat-cart-sheet" className="gap-0">
        <SheetHeader className="border-b border-border">
          <SheetTitle>
            <Trans>Cart</Trans>
          </SheetTitle>
        </SheetHeader>
        <CartList>
          {cart.items.map((entry) => (
            <CartRow
              key={`${entry.messageId}:${entry.index}`}
              item={entry.item}
              onRemove={
                cart.setItem
                  ? () =>
                      cart.setItem?.({
                        messageId: entry.messageId,
                        index: entry.index,
                        inCart: false,
                      })
                  : undefined
              }
            />
          ))}
        </CartList>
        <SheetFooter className="flex-row justify-end border-t border-border">
          <Button variant="ghost" disabled={!cart.clear} onClick={() => cart.clear?.()}>
            <Trans>Clear</Trans>
          </Button>
          <Button
            data-testid="chat-cart-checkout"
            disabled={!cart.checkout}
            onClick={() => cart.checkout?.()}
          >
            <Trans>Checkout</Trans>
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

/** Product links go through the same confirmation as links in the chat; the sheet sits outside it. */
function CartList({ children }: { children: ReactNode }) {
  const list = useRef<HTMLUListElement>(null);
  const linkDialog = useLinkPrompt(list);
  return (
    <>
      <ul ref={list} className="min-h-0 flex-1 divide-y divide-border overflow-y-auto px-4">
        {children}
      </ul>
      {linkDialog}
    </>
  );
}

function CartRow({ item, onRemove }: { item: ProductItem; onRemove?: () => void }) {
  const { t } = useLingui();
  const href = productLinkHref(item.href);
  const store = productStoreName(item);
  return (
    <li className="flex items-start gap-2 py-3">
      <div className="min-w-0 flex-1">
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          dir="auto"
          className="line-clamp-2 text-body font-medium text-foreground hover:underline"
        >
          {item.title}
        </a>
        <div className="flex gap-3 text-body-sm text-muted-foreground">
          {store ? (
            <span className="truncate" dir="auto">
              {store}
            </span>
          ) : null}
          {item.price ? (
            <span className="shrink-0" dir="auto">
              {item.price}
            </span>
          ) : null}
        </div>
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t`Remove ${item.title} from cart`}
        disabled={!onRemove}
        onClick={onRemove}
      >
        <X />
      </Button>
    </li>
  );
}
