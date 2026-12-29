import * as z from "zod";
import { ComputerSizeSchema } from "../computers/computer.js";
import { ByokTierSchema } from "./billing.js";

/** `GET` without a session: the plans on sale, for the marketing site's pricing page. */
export const PUBLIC_PLANS_PATH = "/api/v1/billing/plans";

const cents = z.number().int().nonnegative();

/** What a plan costs and includes. Nothing else of the deployment's billing configuration. */
const PublicPlanSchema = z.object({
  tier: ByokTierSchema,
  name: z.string(),
  monthlyPriceCents: cents,
  /** Null offers the plan monthly only. */
  annualPriceCents: cents.nullable(),
  includedCreditCents: cents,
  computerSize: ComputerSizeSchema,
  /** Hours of the plan's computer size its monthly computer limit buys; absent without a limit. */
  computerHours: z.number().nonnegative().optional(),
});
export type PublicPlan = z.infer<typeof PublicPlanSchema>;

/** Empty where the deployment sells no plans. */
export const PublicPlansSchema = z.object({ plans: z.array(PublicPlanSchema) });
export type PublicPlans = z.infer<typeof PublicPlansSchema>;
