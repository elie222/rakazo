import type { ComposerMention, ComposerMentionBinding } from "@rakazo/core";
import { composerSelectedMentions } from "@rakazo/core";
import type { RefObject } from "react";
import { createContext, useContext, useEffect, useImperativeHandle, useRef } from "react";
import type { PageSession } from "../pages/pages";
import { chatWasDeleted, subscribeComposerOffer } from "./composer-draft";

/** Only a mounted, editable composer can accept a cart handoff. */
export type CartComposer = {
  draftKey: string;
  text: string;
  mentions: readonly ComposerMention[];
  groupMembers?: readonly { botId: string; name: string }[];
  append: (text: string) => void;
};

export const CartComposerContext = createContext<RefObject<CartComposer | null> | null>(null);

export const appendOfferText = (draft: string, text: string) =>
  draft.trim() ? `${draft.trimEnd()} ${text}` : text;

/** Cards and open pages address this composer; a checkout also checks it can accept the draft. */
export function useComposerOffers({
  draftKey,
  pageSession,
  groupMembers,
  blocked,
  composition,
  append,
}: {
  draftKey: string;
  pageSession: PageSession | null;
  groupMembers: CartComposer["groupMembers"];
  blocked: boolean;
  composition: RefObject<{ text: string; bindings: readonly ComposerMentionBinding[] }>;
  append: (text: string) => void;
}) {
  const listener = useRef(append);
  listener.current = append;
  useEffect(() => pageSession?.subscribeReply((text) => listener.current(text)), [pageSession]);
  useEffect(() => subscribeComposerOffer(draftKey, (text) => listener.current(text)), [draftKey]);
  const ref = useContext(CartComposerContext);
  useImperativeHandle<CartComposer | null, CartComposer | null>(ref, () =>
    blocked || chatWasDeleted(draftKey)
      ? null
      : {
          draftKey,
          groupMembers,
          get text() {
            return composition.current.text;
          },
          get mentions() {
            return composerSelectedMentions(composition.current.bindings);
          },
          append,
        },
  );
}
