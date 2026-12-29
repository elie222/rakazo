import { t } from "@lingui/core/macro";
import type { CartItem } from "@rakazo/contracts";
import { handOffCart as offerCart } from "@rakazo/i18n/cart-checkout";
import type { CartComposer } from "../../../lib/composer/cart-composer";
import { appendOfferText } from "../../../lib/composer/cart-composer";
import type { ChatTarget } from "../../../lib/query/query";
import type { RpcClient } from "../../../lib/query/rpc";

export async function handOffCart({
  rpc,
  input,
  shown,
  receiver,
  cancelled,
  close,
}: {
  rpc: Pick<RpcClient["threads"], "cart" | "clearCart">;
  input: ChatTarget & { expectedThreadId: string };
  shown: readonly CartItem[];
  receiver: () => CartComposer | null;
  cancelled: () => boolean;
  close: () => void;
}) {
  const only = await offerCart(
    shown.map(({ entryId }) => entryId),
    (checkout) => rpc.cart({ ...input, checkout }),
    () => {
      const composer = receiver();
      return (
        composer && {
          members: composer.groupMembers,
          snapshot: (offer) => {
            const mentions = composer.mentions;
            if (mentions.some((mention) => mention.kind === "connector"))
              throw new Error(t`Finish the current draft before checking out.`);
            return {
              mentions,
              promptText: offer ? appendOfferText(composer.text, offer) : composer.text,
            };
          },
          append(text) {
            composer.append(text);
            close();
          },
        }
      );
    },
    cancelled,
  );
  if (only.length) await rpc.clearCart({ ...input, only });
}
