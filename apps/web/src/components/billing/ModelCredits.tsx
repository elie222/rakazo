import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { BillingStatus, ByokInterval, ByokTier, HeldCreditAmount } from "@rakazo/contracts";
import {
  byokTierChangeOffered,
  byokTrialRenewalOffered,
  byokYearlySwitchSavings,
  DEFAULT_MONTHLY_CREDIT_AMOUNT,
  HeldCreditAmountSchema,
  isCancelledTrial,
  MODEL_CREDIT_AMOUNTS,
  ModelCreditAmountSchema,
  offeredCreditAmounts,
  usdToCredits,
} from "@rakazo/contracts";
import {
  ownKeySubscriptionCents,
  subscribedTier,
  subscriptionLive,
  tierPriceCents,
} from "@rakazo/core";
import {
  billingDateLabel,
  formatBillingAmount,
  formatBillingDate,
  formatBillingPrice,
  formatCredits,
  usedUpKindNotices,
} from "@rakazo/i18n/billing";
import { tierComputerDescription } from "@rakazo/i18n/computer-usage";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  SectionHeading,
  toast,
} from "@rakazo/ui-web";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { analyticsSurface } from "../../lib/platform/desktop";
import { useSave } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
import { ConfirmDialog } from "../ConfirmDialog";
import { SettingsCard } from "../settings/SettingsRows";
import { ComputerUsage } from "./ComputerUsage";
import type { CreditAmount } from "./PlanControls";
import { ByokIntervalToggle, ByokTierSelect, CreditAmountSelect } from "./PlanControls";
import { IncludedUsageMeter } from "./PlanUsage";

type TierOffer = NonNullable<BillingStatus["byokTiers"]>[number];

/** The free period's subscribe button, at the chosen tier and interval. */
function SubscribeLabel({ price, annualPrice }: { price: string; annualPrice: string | null }) {
  return annualPrice ? (
    <Trans>Subscribe for {annualPrice} / year</Trans>
  ) : (
    <Trans>Subscribe for {price} / month</Trans>
  );
}

/** Keeps a cancelled trial, on the tier and billing period picked here. */
function RenewTrial({
  status,
  disabled,
  onRenew,
}: {
  status: BillingStatus;
  disabled: boolean;
  onRenew: (plan: { tier: ByokTier; interval: ByokInterval }) => void;
}) {
  const { i18n } = useLingui();
  const tiers = status.byokTiers ?? [];
  const current = subscribedTier(status)?.tier ?? "standard";
  const [tier, setTier] = useState<ByokTier>(current);
  const [chosenInterval, setChosenInterval] = useState<ByokInterval>(
    status.byokInterval ?? "month",
  );
  const offer = tiers.find((candidate) => candidate.tier === tier);
  if (!offer) return null;
  const interval = offer.annualPriceCents ? chosenInterval : "month";
  // The plan the trial already has keeps the price it was started at.
  const kept = tier === current && interval === (status.byokInterval ?? "month");
  const price = formatBillingPrice(
    {
      amount:
        (kept ? status.byokPriceCents : tierPriceCents(offer, interval)) ?? offer.monthlyPriceCents,
      currency: "usd",
      interval,
      intervalCount: 1,
    },
    i18n.locale,
  );
  return (
    <div className="mt-5 flex flex-wrap items-center gap-3">
      {tiers.length > 1 ? (
        <ByokTierSelect
          tiers={tiers}
          interval={interval}
          value={tier}
          disabled={disabled}
          onChange={(next) => setTier(next.tier)}
        />
      ) : null}
      {offer.annualPriceCents ? (
        <ByokIntervalToggle
          monthlyCents={offer.monthlyPriceCents}
          annualCents={offer.annualPriceCents}
          value={interval}
          onChange={setChosenInterval}
        />
      ) : null}
      <Button disabled={disabled} onClick={() => onRenew({ tier, interval })}>
        <Trans>Renew for {price}</Trans>
      </Button>
    </div>
  );
}

export function ModelCreditsSettings({
  status,
  hasOwnModel,
  refresh,
}: {
  status: BillingStatus;
  /** False when no own-key model credential is connected yet (e.g. running on starter credits). */
  hasOwnModel?: boolean;
  refresh: () => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const recurring =
    status.monthlyAmountCents && !["canceled", "none", "incomplete"].includes(status.state);
  const [chosenAmount, setChosenAmount] = useState<CreditAmount | null>(null);
  // Follows the plan until the owner picks an offered amount; only a live plan keeps a retired one.
  const amount: HeldCreditAmount =
    chosenAmount ??
    (recurring ? HeldCreditAmountSchema : ModelCreditAmountSchema)
      .catch(DEFAULT_MONTHLY_CREDIT_AMOUNT)
      .parse(status.monthlyAmountCents);
  const [topupAmount, setTopupAmount] = useState<CreditAmount>(MODEL_CREDIT_AMOUNTS[0]);
  const [purchaseOpen, setPurchaseOpen] = useState(false);
  const [interval, setByokInterval] = useState<ByokInterval>("month");
  const [endTrialOpen, setEndTrialOpen] = useState(false);
  const [yearlyOpen, setYearlyOpen] = useState(false);
  const [tierTarget, setTierTarget] = useState<TierOffer | null>(null);
  const [checkoutTier, setCheckoutTier] = useState<ByokTier>("standard");
  // Saves through the space the billing panel opened for, not the current selection.
  const change = useSave({
    save: (work: (client: RpcClient) => Promise<void>, client) => work(client),
    onFailed: (error) =>
      toast.error(
        error instanceof ORPCError && error.status === 402
          ? t`Your card was not charged`
          : t`Could not update billing`,
      ),
  });
  const action = change.run;
  const pending = change.pending;
  const balance = formatCredits(usdToCredits(status.balanceUsd ?? 0), i18n.locale);
  const usingStarterCredits =
    status.funding === "byok" && hasOwnModel === false && (status.balanceUsd ?? 0) > 0;
  const freeUntil = status.byokFreeUntil
    ? formatBillingDate(status.byokFreeUntil, i18n.locale || "en")
    : null;
  const price =
    !status.storeManaged && status.byokPriceCents
      ? formatBillingAmount(status.byokPriceCents, "usd", i18n.locale)
      : null;
  const annualPrice = status.byokAnnualPriceCents
    ? formatBillingAmount(status.byokAnnualPriceCents, "usd", i18n.locale)
    : null;
  // A live subscription without monthly credits is the own-key plan, at the price it was bought at.
  const ownKeyCents = ownKeySubscriptionCents(status);
  const ownKeyDate = billingDateLabel(status, i18n.locale || "en");
  const ownKeyPrice = ownKeyCents
    ? formatBillingPrice(
        {
          amount: ownKeyCents,
          currency: "usd",
          interval: status.byokInterval ?? "month",
          intervalCount: 1,
        },
        i18n.locale,
      )
    : null;
  const yearlySavings = byokYearlySwitchSavings(status);
  const tiers = status.byokTiers ?? [];
  const currentTier = subscribedTier(status);
  const tierChange = byokTierChangeOffered(status) && currentTier;
  const subscribedInterval = status.byokInterval ?? "month";
  const tierTargetName = tierTarget?.name;
  const tierTargetPrice = tierTarget && tierPriceCents(tierTarget, subscribedInterval);
  const tierTargetLabel = tierTargetPrice
    ? formatBillingPrice(
        {
          amount: tierTargetPrice,
          currency: "usd",
          interval: subscribedInterval,
          intervalCount: 1,
        },
        i18n.locale,
      )
    : null;
  // A free period subscribes at the tier it picks; without tiers, the plan's own prices apply.
  const checkoutOffer = tiers.find((offer) => offer.tier === checkoutTier);
  const checkoutMonthlyCents = checkoutOffer?.monthlyPriceCents ?? status.byokPriceCents;
  const checkoutAnnualCents = checkoutOffer
    ? checkoutOffer.annualPriceCents
    : status.byokAnnualPriceCents;
  const checkoutPrice = checkoutMonthlyCents
    ? formatBillingAmount(checkoutMonthlyCents, "usd", i18n.locale)
    : null;
  const checkoutAnnualPrice = checkoutAnnualCents
    ? formatBillingAmount(checkoutAnnualCents, "usd", i18n.locale)
    : null;
  const planCard = Boolean(ownKeyPrice || status.storeManaged);
  const cancelPlan =
    status.canManage && subscriptionLive(status.state) && !status.cancelAtPeriodEnd ? (
      <Button
        variant="ghost"
        disabled={pending}
        onClick={() =>
          action(async (client) => {
            const { url } = await client.billing.portal({ flow: "cancel" });
            window.location.assign(url);
          })
        }
      >
        {status.state === "trialing" ? <Trans>Cancel trial</Trans> : <Trans>Cancel plan</Trans>}
      </Button>
    ) : null;
  return (
    <div data-testid="model-credits" className="space-y-5">
      {planCard ? (
        <SettingsCard data-testid="own-key-plan">
          <SectionHeading variant="label">
            {status.unifiedPlan ? <Trans>Plan</Trans> : <Trans>Your subscription or API key</Trans>}
          </SectionHeading>
          {ownKeyPrice ? (
            <p className="mt-2 text-display font-medium tabular-nums">{ownKeyPrice}</p>
          ) : null}
          {ownKeyDate ? <p className="mt-2 text-body text-muted-foreground">{ownKeyDate}</p> : null}
          {currentTier ? (
            <p className="mt-2 text-body text-muted-foreground">
              {tierChange
                ? tierComputerDescription(currentTier)
                : `${currentTier.name} · ${tierComputerDescription(currentTier)}`}
            </p>
          ) : null}
          {tierChange || yearlySavings !== null || cancelPlan ? (
            <div className="mt-5 flex flex-wrap items-center gap-3">
              {tierChange ? (
                <ByokTierSelect
                  tiers={tiers}
                  interval={subscribedInterval}
                  value={currentTier.tier}
                  disabled={pending}
                  onChange={(offer) => {
                    if (offer.tier !== currentTier.tier) setTierTarget(offer);
                  }}
                />
              ) : null}
              {yearlySavings !== null ? (
                <Button variant="secondary" disabled={pending} onClick={() => setYearlyOpen(true)}>
                  <Trans>Switch to yearly</Trans>
                  <span className="text-success">−{yearlySavings}%</span>
                </Button>
              ) : null}
              {cancelPlan}
            </div>
          ) : null}
        </SettingsCard>
      ) : null}
      <SettingsCard>
        <div className="flex items-center justify-between">
          <SectionHeading variant="label">
            {status.planUsage ? <Trans>AI usage</Trans> : <Trans>Available credits</Trans>}
          </SectionHeading>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t`Refresh credits`}
            disabled={pending}
            onClick={() => action(refresh)}
          >
            <RefreshCw />
          </Button>
        </div>
        {status.planUsage ? (
          <div className="mt-3 space-y-2">
            <IncludedUsageMeter usage={status.planUsage} ending={status.cancelAtPeriodEnd} />
            {status.unifiedPlan && status.planUsage.usedPercent >= 90 ? (
              <p className="text-body-sm text-muted-foreground">
                <Trans>
                  Upgrade your plan, add extra credits, or connect your own AI for unlimited usage.
                </Trans>
              </p>
            ) : null}
          </div>
        ) : (
          <p className="mt-2 text-display font-medium tabular-nums">{balance}</p>
        )}
        {usedUpKindNotices(
          status.usedUpKinds ?? [],
          i18n.locale || "en",
          status.creditPurchasesEnabled === true,
        ).map((notice) => (
          <div key={notice.kind} data-testid="used-up-kind" className="mt-3 text-body">
            <p className="font-medium text-foreground">{notice.label}</p>
            <p className="text-muted-foreground">{notice.text}</p>
          </div>
        ))}
        {status.planUsage ? null : (
          <p className="mt-2 text-body text-muted-foreground">
            {usingStarterCredits && freeUntil ? (
              <Trans>Using Rakazo credits. Free plan ends {freeUntil}.</Trans>
            ) : usingStarterCredits ? (
              <Trans>Using Rakazo credits</Trans>
            ) : status.funding === "byok" && freeUntil ? (
              <Trans>Using your API key. Free plan ends {freeUntil}.</Trans>
            ) : status.funding === "byok" ? (
              <Trans>Using your API key</Trans>
            ) : (
              <Trans>Monthly credits expire at renewal. Top-ups do not expire.</Trans>
            )}
          </p>
        )}
        {status.canManage ? (
          <div className="mt-5 flex flex-wrap items-center gap-3">
            {freeUntil && tiers.length > 1 ? (
              <ByokTierSelect
                tiers={tiers}
                interval={interval}
                value={checkoutTier}
                disabled={pending}
                onChange={(offer) => setCheckoutTier(offer.tier)}
              />
            ) : null}
            {freeUntil && checkoutMonthlyCents && checkoutAnnualCents ? (
              <ByokIntervalToggle
                monthlyCents={checkoutMonthlyCents}
                annualCents={checkoutAnnualCents}
                value={interval}
                onChange={setByokInterval}
              />
            ) : null}
            {freeUntil && checkoutPrice ? (
              <Button
                disabled={pending}
                onClick={() =>
                  action(async (client) => {
                    const { url } = await client.billing.checkout({
                      interval: checkoutAnnualPrice ? interval : "month",
                      ...(checkoutOffer ? { tier: checkoutTier } : {}),
                    });
                    window.location.assign(url);
                  })
                }
              >
                <SubscribeLabel
                  price={checkoutPrice}
                  annualPrice={interval === "year" ? checkoutAnnualPrice : null}
                />
              </Button>
            ) : null}
            <Button
              variant={freeUntil ? "secondary" : "default"}
              disabled={!status.creditPurchasesEnabled}
              onClick={() => setPurchaseOpen(true)}
            >
              {status.planUsage ? <Trans>Add extra credits</Trans> : <Trans>Add credits</Trans>}
            </Button>
          </div>
        ) : null}
      </SettingsCard>
      {status.computerHoursLeft != null && (status.canManage || isCancelledTrial(status)) ? (
        <SettingsCard>
          <SectionHeading variant="label">
            <Trans>Computers</Trans>
          </SectionHeading>
          {status.canManage ? (
            <ComputerUsage standardHours={status.standardComputerHours === true} />
          ) : null}
          {status.canManage &&
          !status.storeManaged &&
          status.state === "trialing" &&
          !status.cancelAtPeriodEnd ? (
            <>
              <p className="mt-2 text-body text-muted-foreground">
                <Trans>Trials get fewer hours to prevent abuse.</Trans>
              </p>
              <Button
                className="mt-5"
                variant="secondary"
                disabled={pending}
                onClick={() => setEndTrialOpen(true)}
              >
                <Trans>Start plan now</Trans>
              </Button>
            </>
          ) : isCancelledTrial(status) ? (
            <>
              <p className="mt-2 text-body text-muted-foreground">
                <Trans>Cancelled trials have no computer hours.</Trans>
              </p>
              {byokTrialRenewalOffered(status) ? (
                <RenewTrial
                  status={status}
                  disabled={pending}
                  onRenew={(plan) =>
                    action(async (client) => {
                      await client.billing.renewTrial(plan);
                      await refresh();
                    })
                  }
                />
              ) : status.canManage && status.hasCustomer ? (
                <Button
                  className="mt-5"
                  variant="secondary"
                  disabled={pending}
                  onClick={() =>
                    action(async (client) => {
                      const { url } = await client.billing.portal();
                      window.location.assign(url);
                    })
                  }
                >
                  <Trans>Renew plan</Trans>
                </Button>
              ) : null}
            </>
          ) : status.canManage &&
            status.creditPurchasesEnabled &&
            status.computerHoursLeft === 0 ? (
            <Button
              className="mt-5"
              variant="secondary"
              disabled={pending}
              onClick={() => setPurchaseOpen(true)}
            >
              <Trans>Add extra credits</Trans>
            </Button>
          ) : null}
        </SettingsCard>
      ) : null}
      <ConfirmDialog
        open={endTrialOpen}
        onCancel={() => setEndTrialOpen(false)}
        variant="default"
        title={<Trans>Start your plan now?</Trans>}
        description={
          price ? (
            <Trans>Your trial ends and your card is charged {price} today.</Trans>
          ) : (
            <Trans>Your trial ends and your card is charged today.</Trans>
          )
        }
        confirmDisabled={pending}
        onConfirm={() =>
          action(async (client) => {
            setEndTrialOpen(false);
            await client.billing.endTrial();
            await refresh();
          })
        }
        confirmLabel={<Trans>Start plan</Trans>}
      />
      <ConfirmDialog
        open={yearlyOpen}
        onCancel={() => setYearlyOpen(false)}
        variant="default"
        title={<Trans>Switch to yearly?</Trans>}
        description={
          status.state === "trialing" ? (
            <Trans>Your plan becomes {annualPrice} / year when your trial ends.</Trans>
          ) : (
            <Trans>
              Your card is charged {annualPrice} today, less the unused part of this month.
            </Trans>
          )
        }
        confirmDisabled={pending}
        onConfirm={() =>
          action(async (client) => {
            setYearlyOpen(false);
            await client.billing.switchToYearly();
            await refresh();
          })
        }
        confirmLabel={<Trans>Switch</Trans>}
      />
      <ConfirmDialog
        open={tierTarget !== null}
        onCancel={() => setTierTarget(null)}
        variant="default"
        title={<Trans>Switch to {tierTargetName}?</Trans>}
        description={
          status.state === "trialing" ? (
            <Trans>Your plan becomes {tierTargetLabel} when your trial ends.</Trans>
          ) : (tierTargetPrice ?? 0) > (status.byokPriceCents ?? 0) ? (
            <Trans>Your card is charged the prorated difference today.</Trans>
          ) : (
            <Trans>The unused difference is credited to your next invoice.</Trans>
          )
        }
        confirmDisabled={pending}
        onConfirm={() =>
          action(async (client) => {
            const tier = tierTarget?.tier;
            setTierTarget(null);
            if (!tier) return;
            await client.billing.changeTier({ tier });
            await refresh();
          })
        }
        confirmLabel={<Trans>Switch</Trans>}
      />
      {status.canManage && !status.unifiedPlan ? (
        <SettingsCard>
          <SectionHeading variant="label">
            <Trans>AI included</Trans>
          </SectionHeading>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <CreditAmountSelect
              monthly
              compact
              offered={offeredCreditAmounts(status)}
              value={amount}
              held={
                recurring
                  ? HeldCreditAmountSchema.safeParse(status.monthlyAmountCents).data
                  : undefined
              }
              onChange={(next) =>
                setChosenAmount(ModelCreditAmountSchema.safeParse(next).data ?? null)
              }
            />
            <Button
              variant="secondary"
              disabled={
                pending ||
                !status.creditPurchasesEnabled ||
                Boolean(recurring && amount === status.monthlyAmountCents)
              }
              onClick={() =>
                action(async (client) => {
                  if (recurring) {
                    await client.billing.setMonthlyCredits({
                      amountCents: ModelCreditAmountSchema.parse(amount),
                    });
                    await refresh();
                  } else {
                    const { url } = await client.billing.purchaseCredits({
                      amountCents: ModelCreditAmountSchema.parse(amount),
                      monthly: true,
                    });
                    window.location.assign(url);
                  }
                })
              }
            >
              {recurring ? (
                amount > (status.monthlyAmountCents ?? 0) ? (
                  <Trans>Upgrade now</Trans>
                ) : amount < (status.monthlyAmountCents ?? 0) ? (
                  <Trans>Downgrade at renewal</Trans>
                ) : (
                  <Trans>Update</Trans>
                )
              ) : (
                <Trans>Subscribe</Trans>
              )}
            </Button>
          </div>
          {status.hasCustomer ? (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <Button
                variant="ghost"
                disabled={pending}
                onClick={() =>
                  action(async (client) => {
                    const { url } = await client.billing.portal();
                    window.location.assign(url);
                  })
                }
              >
                <Trans>Manage billing</Trans>
              </Button>
              {planCard ? null : cancelPlan}
            </div>
          ) : null}
        </SettingsCard>
      ) : status.canManage && status.unifiedPlan && status.hasCustomer ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="ghost"
            disabled={pending}
            onClick={() =>
              action(async (client) => {
                const { url } = await client.billing.portal();
                window.location.assign(url);
              })
            }
          >
            <Trans>Manage billing</Trans>
          </Button>
          {planCard ? null : cancelPlan}
        </div>
      ) : null}
      {status.canManage &&
      status.funding === "byok" &&
      !usingStarterCredits &&
      (status.balanceUsd ?? 0) > 0 ? (
        <Button
          variant="ghost"
          disabled={pending || !status.creditPurchasesEnabled}
          onClick={() =>
            action(async (client) => {
              await client.billing.selectFunding({
                funding: "credits",
                surface: analyticsSurface(),
              });
              window.location.reload();
            })
          }
        >
          <Trans>Use Rakazo credits</Trans>
        </Button>
      ) : null}
      {status.canManage && status.funding !== "byok" && (!recurring || status.cancelAtPeriodEnd) ? (
        <Button
          variant="ghost"
          disabled={pending}
          onClick={() =>
            action(async (client) => {
              const { url } = await client.billing.selectFunding({ funding: "byok" });
              window.location.assign(url ?? "/app?settings=models");
            })
          }
        >
          <Trans>Use my subscription or API key</Trans>
        </Button>
      ) : null}
      {!status.canManage && subscriptionLive(status.state) ? (
        <p className="text-body text-muted-foreground">
          <Trans>Only the organization owner can change or cancel billing.</Trans>
        </p>
      ) : null}
      <Dialog open={purchaseOpen} onOpenChange={setPurchaseOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {status.planUsage ? <Trans>Add extra credits</Trans> : <Trans>Add credits</Trans>}
            </DialogTitle>
            <DialogDescription>
              {status.planUsage ? (
                <Trans>
                  One-time purchase. Used after your monthly allowance and never expires.
                </Trans>
              ) : (
                <Trans>One-time purchase. Credits do not expire.</Trans>
              )}
            </DialogDescription>
          </DialogHeader>
          <CreditAmountSelect
            offered={offeredCreditAmounts(status)}
            value={topupAmount}
            onChange={(next) => setTopupAmount(ModelCreditAmountSchema.parse(next))}
          />
          <Button
            disabled={pending}
            onClick={() =>
              action(async (client) => {
                const { url } = await client.billing.purchaseCredits({
                  amountCents: topupAmount,
                  monthly: false,
                });
                window.location.assign(url);
              })
            }
          >
            <Trans>Continue to checkout</Trans>
          </Button>
        </DialogContent>
      </Dialog>
    </div>
  );
}
