import * as z from "zod";

const Name = z.string().trim().min(1).max(120);
const Amount = z.number().min(-1e12).max(1e12);
// The format alone tells a model enough, and the pattern takes many tokens in each date field.
const Day = z.iso.date().meta({ pattern: undefined });

/** The picture beside a spending category. The bot picks it, so no name is ever interpreted. */
export const MoneyCategoryIcon = z.enum([
  "home",
  "food",
  "shopping",
  "entertainment",
  "transport",
  "travel",
  "personal",
  "health",
  "other",
]);
export type MoneyCategoryIcon = z.infer<typeof MoneyCategoryIcon>;

const MoneyTransaction = z.strictObject({
  name: Name,
  amount: Amount,
  date: Day,
  account: Name.optional(),
});
export type MoneyTransaction = z.infer<typeof MoneyTransaction>;

const SpendingPeriod = z
  .strictObject({
    from: Day,
    to: Day,
    categories: z
      .array(z.strictObject({ name: Name.optional(), icon: MoneyCategoryIcon, amount: Amount }))
      .min(1)
      .max(15),
    pending: Amount.min(0).optional(),
    largest: z.array(MoneyTransaction).max(5).optional(),
  })
  .refine(({ from, to }) => from <= to, "from must not be after to");

export const MoneyInputSchema = z.strictObject({
  currency: z.string().regex(/^[A-Za-z]{3}$/),
  card: z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("spending"),
      subtitle: Name.optional(),
      periods: z.array(SpendingPeriod).min(1).max(6),
    }),
    z.strictObject({
      type: z.literal("balances"),
      accounts: z
        .array(z.strictObject({ name: Name, type: Name.optional(), amount: Amount }))
        .min(1)
        .max(30),
    }),
    z.strictObject({
      type: z.literal("transactions"),
      subtitle: Name,
      transactions: z.array(MoneyTransaction).min(1).max(50),
    }),
  ]),
});
export const MoneyBlock = MoneyInputSchema.extend({
  kind: z.literal("money"),
  /** The card as text, its heading first. The server writes it when it posts the card. */
  lines: z.array(z.string()).optional(),
});
export type MoneyBlock = z.infer<typeof MoneyBlock>;
export type MoneySpending = Extract<MoneyBlock["card"], { type: "spending" }>;
