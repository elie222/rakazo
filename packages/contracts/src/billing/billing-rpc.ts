import { oc } from "@orpc/contract";
import * as z from "zod";
import { AnalyticsAppVersion, AnalyticsSurface } from "../account/analytics.js";
import { Id } from "../ids.js";
import {
  AccessGrantInputSchema,
  AccessGrantSchema,
  CreditCodeSummarySchema,
} from "./access-grants.js";
import {
  BillingClientSchema,
  BillingStatusSchema,
  ByokIntervalSchema,
  ByokPlanQuoteSchema,
  ByokTierSchema,
  HeldCreditAmountSchema,
  ModelCreditAmountSchema,
} from "./billing.js";
import {
  PaymentWalletStatusSchema,
  SpendingLimitSchema,
  SpendingPaymentSchema,
  SpendingStatusSchema,
} from "./payments.js";
import {
  PlanLimitsInputSchema,
  PlanLimitsSchema,
  UsageBreakdownInputSchema,
  UsageBreakdownSchema,
  UsageRecordSchema,
  UsageSummarySchema,
} from "./usage.js";

export const billingRpc = {
  billing: {
    /** Claims an invite code first when one is sent, so the status already reflects it. */
    status: oc
      .input(z.object({ referralCode: z.string().min(1).max(64).optional() }).optional())
      .output(BillingStatusSchema),
    computerUsage: oc.output(
      z.object({
        computers: z.array(
          z.object({
            id: z.string(),
            scope: z.enum(["team", "dedicated"]),
            botName: z.string().nullable(),
            hours: z.number().nonnegative(),
          }),
        ),
        otherHours: z.number().nonnegative(),
      }),
    ),
    /** Re-reads the subscription from the provider, e.g. right after a mobile checkout. */
    refresh: oc.output(BillingStatusSchema),
    selectFunding: oc
      .input(
        z.object({
          funding: z.enum(["byok", "credits"]),
          client: BillingClientSchema,
          surface: AnalyticsSurface.optional(),
          appVersion: AnalyticsAppVersion.optional(),
          /** Billing period of the own-key plan's checkout; monthly when omitted. */
          interval: ByokIntervalSchema.optional(),
          /** The own-key plan's tier; Standard when omitted. */
          tier: ByokTierSchema.optional(),
        }),
      )
      /** `url` is the checkout to pay for the own-key plan before it has access. */
      .output(z.object({ ok: z.literal(true), url: z.string().url().optional() })),
    purchaseCredits: oc
      .input(
        z.object({
          amountCents: ModelCreditAmountSchema,
          monthly: z.boolean(),
          client: BillingClientSchema,
        }),
      )
      .output(z.object({ url: z.string().url() })),
    setMonthlyCredits: oc
      .input(
        z.object({
          amountCents: ModelCreditAmountSchema,
          expectedAmountCents: HeldCreditAmountSchema.optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    checkout: oc
      .input(
        z
          .object({
            client: BillingClientSchema,
            interval: ByokIntervalSchema.optional(),
            /** The own-key plan's tier; Standard when omitted. */
            tier: ByokTierSchema.optional(),
          })
          .optional(),
      )
      .output(z.object({ url: z.string().url() })),
    portal: oc
      .input(
        z.object({ client: BillingClientSchema, flow: z.literal("cancel").optional() }).optional(),
      )
      .output(z.object({ url: z.string().url() })),
    /** Owners only: the account id an app store purchase must carry, after checking none conflicts. */
    startStorePurchase: oc
      .input(z.object({ replacePurchaseToken: z.string().min(1).max(4096).optional() }).optional())
      .output(z.object({ accountId: z.string() })),
    /** Whether a store keeps billing after this account, with its organizations, is deleted. */
    accountDeletion: oc.output(z.object({ storeCancelRequired: z.boolean() })),
    /** Owners only: the buyer closed the store without buying, so web checkout can open again. */
    abandonStorePurchase: oc.output(z.object({ ok: z.literal(true) })),
    /** Owners only: records an app store purchase of the own-key plan made with that account id. */
    verifyStorePurchase: oc
      .input(z.object({ purchaseToken: z.string().min(1).max(4096) }))
      .output(BillingStatusSchema),
    /** Owners only: ends the running trial and bills the first period now. */
    endTrial: oc.output(BillingStatusSchema),
    /** Owners only: moves a monthly own-key plan to yearly, charging the difference now. */
    switchToYearly: oc
      .input(z.object({ quote: ByokPlanQuoteSchema.optional() }).optional())
      .output(BillingStatusSchema),
    /** Owners only: moves the own-key plan to another tier at the same interval, billing the difference now. */
    changeTier: oc
      .input(z.object({ tier: ByokTierSchema, quote: ByokPlanQuoteSchema.optional() }))
      .output(BillingStatusSchema),
    /** Owners only: keeps a trial that was set to cancel, on the chosen own-key plan, billed when the trial ends. */
    renewTrial: oc
      .input(
        z.object({
          tier: ByokTierSchema,
          interval: ByokIntervalSchema,
          quote: ByokPlanQuoteSchema.optional(),
        }),
      )
      .output(BillingStatusSchema),
    /** Records who invited this organization; ignored once it has subscribed. */
    claimReferral: oc
      .input(z.object({ code: z.string().min(1).max(64) }))
      .output(z.object({ ok: z.literal(true) })),
    /** Owners only: adds a credit code's credits to the organization, once per account. */
    redeemCreditCode: oc
      .input(z.object({ code: z.string().trim().min(1).max(64) }))
      .output(z.object({ creditCents: z.number().int().positive() })),
  },
  /** Admins only, on deployments that sell model credits. */
  accessGrants: {
    list: oc.output(z.array(AccessGrantSchema)),
    codes: oc.output(z.array(CreditCodeSummarySchema)),
    create: oc.input(AccessGrantInputSchema).output(AccessGrantSchema),
    revoke: oc.input(z.object({ id: Id })).output(AccessGrantSchema),
  },
  usage: {
    list: oc.output(z.array(UsageRecordSchema)),
    summary: oc.output(UsageSummarySchema),
    breakdown: oc.input(UsageBreakdownInputSchema).output(UsageBreakdownSchema),
    /** Eligible subscription sign-ins and their allowance status; pass `refresh` to re-check. */
    limits: oc.input(PlanLimitsInputSchema).output(z.array(PlanLimitsSchema)),
  },
  /** The account's spending limit for payments its bots make. */
  spendingLimit: {
    get: oc.output(SpendingStatusSchema),
    /** `null` removes the limit. */
    set: oc
      .input(z.object({ limit: SpendingLimitSchema.nullable() }).strict())
      .output(SpendingStatusSchema),
    /** The latest payments that count, newest first. */
    payments: oc.output(z.array(SpendingPaymentSchema)),
  },
  /** The signed-in user's wallet; absent when the deployment offers none. */
  paymentWallet: {
    status: oc.output(PaymentWalletStatusSchema),
    /** Starts a sign-in the user finishes with the provider; `status` then reports it. */
    connect: oc.output(PaymentWalletStatusSchema),
    disconnect: oc.output(PaymentWalletStatusSchema),
  },
};
