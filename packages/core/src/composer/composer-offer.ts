export type ComposerOffer = string | { text: string; replaces: readonly string[] };

export const composerOfferText = (offer: ComposerOffer) =>
  typeof offer === "string" ? offer : offer.text;

export function offeredDraft(current: string, offer: ComposerOffer): string {
  const text = composerOfferText(offer);
  const previous =
    typeof offer === "string" ? undefined : offer.replaces.find((draft) => current.includes(draft));
  if (previous) return current.replace(previous, () => text);
  return current.trim() ? `${current.trimEnd()} ${text}` : text;
}
