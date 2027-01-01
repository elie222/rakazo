import { PhoneCallFact as PhoneCallFactSchema } from "@rakazo/contracts";
import { callableNumber, displayPhoneNumber } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { z } from "zod";

const MAX_FACTS = 12;

export const PlaceCallInput = z.object({
  to: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(80),
  goal: z.string().trim().min(1).max(600),
  facts: z.array(PhoneCallFactSchema).max(MAX_FACTS).default([]),
  /** A language name, such as "Spanish": it goes into the call agent's instructions. */
  language: z
    .string()
    .trim()
    .regex(/^[\p{L} -]{2,35}$/u)
    .optional(),
});
export type PlaceCallInput = z.infer<typeof PlaceCallInput>;

/** The approved request, normalized: what the approval card shows is exactly what is called. */
export function canonicalPlaceCall(args: unknown): PlaceCallInput | { error: string } {
  const parsed = PlaceCallInput.safeParse(args);
  if (!parsed.success) {
    return { error: "place_call needs to, name, goal, and at most 12 facts as {label, value}." };
  }
  const number = callableNumber(parsed.data.to);
  if ("error" in number) return number;
  return { ...parsed.data, to: number.number };
}

/** Lines for the approval card: who is called, what for, and what it may say. */
export function placeCallCardSummary(
  input: PlaceCallInput,
  maxCallMinutes: number,
  newLine: boolean,
) {
  return {
    title: `Call ${input.name} at ${displayPhoneNumber(input.to)}?`,
    lines: [
      `Goal: ${input.goal}`,
      ...(input.language ? [`Speaks ${input.language}`] : []),
      ...input.facts.map((fact) => `May share ${fact.label}: ${fact.value}`),
      "Says it is an AI assistant calling for you. The call is transcribed.",
      `Hangs up after ${maxCallMinutes} minutes at most.`,
      ...(newLine ? ["Sets up a phone number for your calls."] : []),
    ],
  };
}

export async function dailyCallRefusal(
  client: Pick<PrismaClient, "phoneCall">,
  userId: string,
  dailyCalls: number,
): Promise<{ error: string } | undefined> {
  const since = new Date(Date.now() - 24 * 60 * 60_000);
  const today = await client.phoneCall.count({ where: { userId, createdAt: { gt: since } } });
  if (today < dailyCalls) return undefined;
  return { error: `You can place at most ${dailyCalls} calls a day.` };
}
