import { Decimal } from "@prisma/client/runtime/client";

// Keep the full span of finite number inputs (1e-324 to 1e308) plus room for carries.
const Sum = Decimal.clone({ precision: 650 });

export type Tally = { count: number; numbers: number; sum: Decimal; min: number; max: number };
export const emptyTally = (): Tally => ({
  count: 0,
  numbers: 0,
  sum: new Sum(0),
  min: Number.POSITIVE_INFINITY,
  max: Number.NEGATIVE_INFINITY,
});

export function tallied({ count, numbers, sum, min, max }: Tally, withNumbers: boolean) {
  if (!withNumbers) return { count };
  if (!numbers) return { count, sum: 0 };
  return { count, sum: sum.toNumber(), average: sum.div(numbers).toNumber(), min, max };
}

export const add = (tally: Tally, value: unknown) => {
  tally.count += 1;
  if (typeof value !== "number") return;
  tally.numbers += 1;
  tally.sum = tally.sum.plus(value);
  tally.min = Math.min(tally.min, value);
  tally.max = Math.max(tally.max, value);
};
