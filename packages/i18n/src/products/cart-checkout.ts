import { t } from "@lingui/core/macro";
import type { CartItem } from "@rakazo/contracts";
import { messageTextFits } from "@rakazo/contracts";
import type { ComposerMention } from "@rakazo/core";
import { mentionedGroupBotIds, resolveComposerSendPlan } from "@rakazo/core";
import { cartCheckoutText } from "./product-buy.prompt";

type CheckoutComposer = {
  snapshot: (append?: string) => { promptText: string; mentions: readonly ComposerMention[] };
  members?: readonly { botId: string; name: string }[];
  append: (text: string) => void;
};

function recipient(composer: CheckoutComposer, append?: string) {
  const { promptText, mentions } = composer.snapshot(append);
  const plan = resolveComposerSendPlan({ text: promptText, mentions, hasAttachments: false });
  if (plan.rerouteGroupId || plan.shouldRunRoutines)
    throw new Error(t`Finish the current draft before checking out.`);
  if (!messageTextFits(promptText) || !messageTextFits(plan.trimmed))
    throw new Error(t`Shorten the draft or remove an item before checking out.`);
  if (!composer.members) return undefined;
  const bots = mentionedGroupBotIds({
    text: plan.trimmed,
    members: composer.members.map(({ botId: id, name }) => ({ id, name })),
    explicitMentions: mentions.flatMap((mention) => (mention.kind === "bot" ? [mention.id] : [])),
  });
  if (bots.length !== 1) throw new Error(t`Mention one bot in the draft before checking out.`);
  return bots[0];
}

/** Return only the fresh entries actually appended to the intended, still-mounted composer. */
export async function handOffCart(
  shown: readonly string[],
  read: (checkout: { botId?: string }) => Promise<CartItem[]>,
  receiver: () => CheckoutComposer | null | undefined,
  cancelled?: () => boolean,
): Promise<string[]> {
  const current = () => {
    const composer = receiver();
    if (!composer) throw new Error(t`Open the chat composer before checking out.`);
    return composer;
  };
  if (cancelled?.()) return [];
  const botId = recipient(current());
  const fresh = await read(botId ? { botId } : {});
  if (cancelled?.()) return [];
  const ids = new Set(shown);
  const entries = fresh.filter(({ entryId }) => ids.has(entryId));
  if (!entries.length) return [];
  const text = cartCheckoutText(entries.map(({ item }) => item));
  if (!text) throw new Error(t`Remove an item before checking out.`);
  const composer = current();
  if (recipient(composer) !== botId || recipient(composer, text) !== botId)
    throw new Error(t`Mention one bot in the draft before checking out.`);
  composer.append(text);
  return entries.map(({ entryId }) => entryId);
}
