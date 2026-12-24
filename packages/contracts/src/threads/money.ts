import * as z from "zod";

const Name = z.string().trim().min(1).max(120);
const Ending = z.string().trim().min(1).max(8).describe("Last digits of the account").optional();
const Amount = z.number().min(-1e12).max(1e12);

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
  amount: Amount.describe("Positive for money out, negative for money in"),
  date: z.iso.date(),
  account: Name.optional(),
  ending: Ending,
});
export type MoneyTransaction = z.infer<typeof MoneyTransaction>;

const SpendingPeriodInput = z
  .strictObject({
    from: z.iso.date(),
    to: z.iso.date().describe("Last day the figures cover"),
    categories: z
      .array(
        z.strictObject({
          name: Name,
          icon: MoneyCategoryIcon,
          amount: Amount.describe("Money spent, negative when refunds exceed it"),
        }),
      )
      .min(1)
      .max(15),
    pending: Amount.positive().describe("Pending charges not in the categories").optional(),
    largest: z.array(MoneyTransaction).max(5).optional(),
  })
  .refine(({ from, to }) => from <= to, "from must not be after to");

export const MoneyInputSchema = z.strictObject({
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/)
    .describe("ISO 4217 code"),
  card: z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("spending"),
      periods: z.array(SpendingPeriodInput).min(1).max(6).describe("One per month"),
    }),
    z.strictObject({
      type: z.literal("balances"),
      accounts: z
        .array(
          z.strictObject({
            name: Name,
            ending: Ending,
            type: Name.optional(),
            amount: Amount.describe("Negative for money owed"),
          }),
        )
        .min(1)
        .max(30),
    }),
    z.strictObject({
      type: z.literal("transactions"),
      subtitle: Name.describe("Filter and dates, in the user's language"),
      transactions: z.array(MoneyTransaction).min(1).max(50),
    }),
  ]),
});
export const MoneyBlock = MoneyInputSchema.extend({ kind: z.literal("money") });
export type MoneyBlock = z.infer<typeof MoneyBlock>;
export type MoneySpending = Extract<MoneyBlock["card"], { type: "spending" }>;
