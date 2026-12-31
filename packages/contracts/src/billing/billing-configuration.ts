import * as z from "zod";
import { ComputerSizeSchema } from "../computers/computer.js";

/** What a ledger entry paid for. Every kind is charged the same way; the label sets its price and limit. */
export const BillingKindSchema = z.enum([
  "model",
  "paid_service",
  "speech",
  "image",
  "video",
  "computer",
  "meeting",
  "telephony",
  "web_search",
]);
export type BillingKind = z.infer<typeof BillingKindSchema>;

/** The units a kind without a provider-reported cost is priced in. */
const UNIT_PRICED_KINDS: Partial<Record<BillingKind, readonly string[]>> = {
  computer: ComputerSizeSchema.options.map((size) => `${size}-hour`),
  meeting: ["minute"],
  telephony: ["minute"],
};

const cents = z.number().int().nonnegative().max(100_000_000);
/**
 * The most one hold may cover for an action of unknown length, such as a live call; the action
 * reserves again before it runs out. Unset, the action's own cap applies.
 */
const longestHoldMinutes = z.number().int().positive().max(1440).optional();
const kindPrice = z.union([
  /** The customer price is the provider's cost times this. */
  z.strictObject({ multiple: z.number().finite().positive().max(100), longestHoldMinutes }),
  /** USD per unit, for a kind no provider reports a cost for. */
  z.strictObject({
    unitPricesUsd: z.record(z.string(), z.number().finite().nonnegative()),
    longestHoldMinutes,
  }),
]);
/** Monthly caps, in cents, on how much of a plan's included credits each kind may spend. */
const limits = z.partialRecord(BillingKindSchema, cents);

const trialPlan = z.strictObject({
  /** The one-time credit an own-key plan starts with. */
  includedCreditCents: cents,
  /**
   * Monthly computer allowance, in cents, for legacy own-key subscriptions and free own-key
   * periods (which carry no unified AI credit lot). Unified plans spend included credits up to
   * the plan's `computer` limit instead.
   */
  computerAllowanceCents: cents.optional(),
  limits: limits.default({}),
});
const paidPlan = z.strictObject({
  name: z.string().trim().min(1).max(40),
  monthlyPriceCents: cents.positive(),
  /** Null offers the plan monthly only. */
  annualPriceCents: cents.positive().nullable(),
  /** Granted each monthly window; the tier's AI usage label is this over Standard's. */
  includedCreditCents: cents.positive(),
  /**
   * Older own-key-only subscriptions at or below these prices get no included credits; null when
   * the tier has none. Fixed rather than read from today's prices, so changing a price never
   * reclassifies a subscriber. Required, so forgetting it cannot grant legacy subscribers credits.
   */
  legacyPriceCents: z.strictObject({ month: cents, year: cents }).nullable(),
  /** The largest computer size the plan runs. */
  computerSize: ComputerSizeSchema,
  /**
   * Monthly computer allowance, in cents, for legacy own-key subscriptions and free own-key
   * periods (which carry no unified AI credit lot). Unified plans spend included credits up to
   * the plan's `computer` limit instead.
   */
  computerAllowanceCents: cents.optional(),
  limits: limits.default({}),
});

/**
 * Deployment-owned prices and plans. Absent, the deployment sells no plans and meters nothing
 * beyond the credits an organization holds.
 */
export const BillingConfigurationSchema = z
  .strictObject({
    kinds: z.record(BillingKindSchema, kindPrice),
    plans: z.strictObject({
      trial: trialPlan,
      standard: paidPlan,
      pro: paidPlan,
      max: paidPlan,
      ultra: paidPlan,
    }),
    /**
     * @deprecated The former separate allowances, all ignored, and accepted so existing
     * configurations stay valid.
     */
    allowances: z
      .strictObject({
        /**
         * @deprecated Ignored. Images and video spend included credits up to the plans' `image`
         * and `video` limits.
         */
        mediaCents: cents.optional(),
        /** @deprecated Ignored. Speech spends included credits up to the plans' `speech` limit. */
        speechPercent: z.number().int().min(0).max(100).optional(),
        /** @deprecated Ignored. Computers on a monthly credit plan spend its credits. */
        creditPlanComputerPercent: z.number().int().min(0).max(100).optional(),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    // No provider reports what computer time costs, so every size needs its price per hour.
    const computer = value.kinds.computer;
    const sizes = UNIT_PRICED_KINDS.computer!;
    if (!("unitPricesUsd" in computer) || sizes.some((unit) => !(unit in computer.unitPricesUsd)))
      ctx.addIssue({
        code: "custom",
        path: ["kinds", "computer"],
        message: `Computers are priced per hour by size: ${sizes.join(", ")}`,
      });
    for (const [kind, price] of Object.entries(value.kinds)) {
      if (!("unitPricesUsd" in price)) continue;
      const units = UNIT_PRICED_KINDS[kind as BillingKind];
      const keys = Object.keys(price.unitPricesUsd);
      if (!units || !keys.length || keys.some((unit) => !units.includes(unit)))
        ctx.addIssue({
          code: "custom",
          path: ["kinds", kind],
          message: units ? `Units are ${units.join(", ")}` : "This kind is priced by a multiple",
        });
    }
  });
export type BillingConfiguration = z.infer<typeof BillingConfigurationSchema>;
