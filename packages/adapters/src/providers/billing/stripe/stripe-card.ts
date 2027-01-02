import { z } from "zod";

export const stripeCardSchema = z.object({
  fingerprint: z.string().nullish(),
  brand: z.string().nullish(),
  funding: z.string().nullish(),
  country: z.string().nullish(),
});

type StripeCard = z.infer<typeof stripeCardSchema>;

export function cardSnapshotFields(
  method: string | { card?: StripeCard | null } | null | undefined,
) {
  const card = typeof method === "object" ? method?.card : undefined;
  const cardFingerprint = card?.fingerprint ?? undefined;
  const cardBrand = card?.brand?.trim().toLowerCase() || undefined;
  const cardFunding = card?.funding?.trim().toLowerCase() || undefined;
  const cardCountry = card?.country?.trim().toUpperCase() || undefined;
  return {
    ...(cardFingerprint ? { cardFingerprint } : {}),
    ...(cardBrand ? { cardBrand } : {}),
    ...(cardFunding ? { cardFunding } : {}),
    ...(cardCountry ? { cardCountry } : {}),
  };
}
