import { createKeyedListeners } from "@rakazo/core";
import { createContext } from "react";

export const ComposerOfferContext = createContext<((text: string) => void) | null>(null);

const offers = createKeyedListeners<string>();

/** Starter prompts from outside the thread can also reach an already mounted composer. */
export const offerComposerText = offers.emit;
export const subscribeComposerOffer = offers.subscribe;
