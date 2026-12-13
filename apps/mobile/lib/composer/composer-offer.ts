import type { ComposerOffer } from "@rakazo/core";
import { createKeyedListeners } from "@rakazo/core";
import type { MobileMessage } from "../api/mobile-types";

const offers = createKeyedListeners<
  ComposerOffer | { text: string; replaces: readonly string[]; replyTo: MobileMessage }
>();

/** Text a card in a chat hands to that chat's composer; the person still sends it. */
export const offerComposerText = offers.emit;
export const subscribeComposerOffer = offers.subscribe;
