import { Trans, useLingui } from "@lingui/react/macro";
import { useLinkPrompt } from "@rakazo/chat-ui/web";
import type { ProductItem } from "@rakazo/contracts";
import { productLinkHref, productStoreName } from "@rakazo/core";
import { Button, Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@rakazo/ui-web";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { useRef } from "react";
import { useChatCart } from "./chat-cart";

export function ChatCartSheet({ onClose }: { onClose: () => void }) {
  const cart = useChatCart();
  if (!cart) return null;
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent side="right" data-testid="chat-cart-sheet" className="gap-0">
        <SheetHeader className="border-b border-border">
          <SheetTitle>
            <Trans>Cart</Trans>
          </SheetTitle>
        </SheetHeader>
        <CartList>
          {cart.items.map((entry) => (
            <CartRow
              key={entry.entryId}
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
            onClick={() => cart.checkout?.(cart.items)}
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
        {item.variant && (
          <div className="truncate text-body-sm text-muted-foreground" dir="auto">
            {item.variant}
          </div>
        )}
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
