import * as z from "zod";

const DINING_MAX_VENUES = 10;
const DINING_MAX_SLOTS = 8;

/** A calendar date that exists, as YYYY-MM-DD. */
const DiningDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const [year, month, day] = value.split("-").map(Number) as [number, number, number];
    const date = new Date(Date.UTC(year, month - 1, day));
    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    );
  }, "Not a real date");

/** Local time of day, 24-hour HH:MM. */
const DiningTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** Links in a card open from the chat, so they are plain HTTPS addresses without credentials. */
const DiningLinkSchema = z
  .string()
  .max(2_048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password;
    } catch {
      return false;
    }
  }, "Not an HTTPS link");

const DiningSlotSchema = z.strictObject({ date: DiningDateSchema, time: DiningTimeSchema });
export type DiningSlot = z.infer<typeof DiningSlotSchema>;

const DiningVenueSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  url: DiningLinkSchema.optional(),
  photo: DiningLinkSchema.optional(),
  rating: z.number().min(0).max(5).optional(),
  reviews: z.number().int().nonnegative().optional(),
  /** 1 to 4 dollar signs. */
  price: z.number().int().min(1).max(4).optional(),
  categories: z.array(z.string().trim().min(1).max(60)).max(3).default([]),
  address: z.string().trim().min(1).max(300).optional(),
  /** Open times the bot saw on a booking page; nothing here books a table. */
  slots: z.array(DiningSlotSchema).max(DINING_MAX_SLOTS).default([]),
});
export type DiningVenue = z.infer<typeof DiningVenueSchema>;

/** What the bot found for one party on one date. */
export const DiningInputSchema = z.strictObject({
  partySize: z.number().int().min(1).max(20),
  date: DiningDateSchema,
  venues: z.array(DiningVenueSchema).min(1).max(DINING_MAX_VENUES),
});

export const DiningBlockSchema = DiningInputSchema.extend({ kind: z.literal("dining") });
export type DiningBlock = z.infer<typeof DiningBlockSchema>;
