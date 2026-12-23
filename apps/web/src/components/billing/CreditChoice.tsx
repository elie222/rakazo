import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { BillingStatus, ByokInterval, ByokTier } from "@rakazo/contracts";
import {
  billingPortalOffered,
  DEFAULT_MONTHLY_CREDIT_AMOUNT,
  ModelCreditAmountSchema,
  offeredCreditAmounts,
  SELF_HOST_URL,
} from "@rakazo/contracts";
import { formatBillingAmount, formatMonthlyPrice } from "@rakazo/i18n/billing";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  SectionHeading,
  toast,
} from "@rakazo/ui-web";
import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { useSignOut } from "../../lib/auth/sign-out";
import { desktopBridge } from "../../lib/platform/desktop";
import type { RpcClient } from "../../lib/query/rpc";
import { rpc } from "../../lib/query/rpc";
import { AccountMenu } from "../account/AccountMenu";
import { InfoTooltip } from "../InfoTooltip";
import type { CreditAmount } from "./PlanControls";
import { ByokIntervalToggle, ByokTierSelect, CreditAmountSelect } from "./PlanControls";

/** A checked line on a plan, with more about it behind an info button when it needs it. */
type PlanFeature = string | { text: string; info: { label: string; text: string } };

/** One plan to choose: its name, price, what it includes and the button that picks it. */
function PlanCard({
  title,
  titleAction,
  price,
  detail,
  features,
  action,
  highlighted = false,
}: {
  title: ReactNode;
  /** Beside the title, in a row as tall as a segmented toggle so cards side by side line up. */
  titleAction?: ReactNode;
  price: ReactNode;
  detail?: ReactNode;
  features: PlanFeature[];
  action: ReactNode;
  highlighted?: boolean;
}) {
  return (
    <Card className={highlighted ? "ring-2 ring-primary" : undefined}>
      <CardHeader className="flex min-h-9 flex-wrap items-center justify-between gap-3">
        <SectionHeading as="h2" variant="heading">
          {title}
        </SectionHeading>
        {titleAction}
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-4">
        {price}
        {detail ? <p className="text-body text-muted-foreground">{detail}</p> : null}
        <ul className="space-y-3 text-body">
          {features.map((feature) => {
            const text = typeof feature === "string" ? feature : feature.text;
            return (
              <li key={text} className="flex gap-2">
                <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <span>{text}</span>
                {typeof feature === "string" ? null : (
                  <InfoTooltip label={feature.info.label}>{feature.info.text}</InfoTooltip>
                )}
              </li>
            );
          })}
        </ul>
      </CardContent>
      <CardFooter className="border-t-0 bg-transparent">{action}</CardFooter>
    </Card>
  );
}

/** "$12 / month", the way a plan card shows its price. */
function MonthlyPrice({ cents }: { cents: number }) {
  const { i18n } = useLingui();
  return (
    <p className="flex items-baseline gap-1">
      <span className="text-display font-medium tracking-tight">
        {formatBillingAmount(cents, "usd", i18n.locale)}
      </span>
      <span className="text-body text-muted-foreground">
        <Trans>/ month</Trans>
      </span>
    </p>
  );
}

export type BillingTarget = "checkout" | "portal" | { monthlyAmountCents: number };

export function CreditChoice({
  status,
  client,
  openBilling = (url) => window.location.assign(url),
  dismissible = false,
  initialTier = "standard",
  initialInterval = "year",
}: {
  status: BillingStatus;
  client: RpcClient;
  openBilling?: (url: string, target: BillingTarget) => void;
  dismissible?: boolean;
  initialTier?: ByokTier;
  initialInterval?: ByokInterval;
}) {
  const { t, i18n } = useLingui();
  const features = [
    t`Bots and browser automation`,
    t`Scheduled routines`,
    t`Web, desktop and mobile`,
  ];
  const trialDays = status.trialDays;
  const [amount, setAmount] = useState<CreditAmount>(DEFAULT_MONTHLY_CREDIT_AMOUNT);
  const [chosenInterval, setByokInterval] = useState(initialInterval);
  const tiers = status.byokTiers ?? [];
  const [chosenTier, setTier] = useState(initialTier);
  const tier = tiers.some((candidate) => candidate.tier === chosenTier) ? chosenTier : "standard";
  const offer = tiers.find((candidate) => candidate.tier === tier);
  const monthlyCents = offer?.monthlyPriceCents ?? status.byokPriceCents;
  const annualCents = offer ? offer.annualPriceCents : status.byokAnnualPriceCents;
  // A tier offered monthly only bills monthly whatever was picked before.
  const interval = annualCents ? chosenInterval : "month";
  const [pending, setPending] = useState(false);
  const { logOut, signingOut } = useSignOut("/sign-in", toast.error);
  // A choice that answers after the plans were closed must not leave the app.
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  const target = desktopBridge() ? { client: "desktop" as const } : undefined;
  function go(url: string, destination: BillingTarget = "checkout") {
    if (!closed.current) openBilling(url, destination);
  }
  // Reported once, as first shown, and only when required: opened from the app it is not a
  // first plan choice.
  useEffect(() => {
    if (dismissible) return;
    void bestEffort(
      "report the plans screen",
      Promise.resolve().then(() =>
        rpc.analytics.screen({
          screen: "plans",
          surface: desktopBridge() ? "desktop" : "web",
        }),
      ),
    );
  }, []);
  async function choose(ownKey: boolean) {
    setPending(true);
    const terms = { ...target, interval, ...(offer ? { tier } : {}) };
    try {
      if (ownKey && status.byokFreeUntil) {
        go((await client.billing.checkout(terms)).url);
      } else if (ownKey) {
        const { url } = await client.billing.selectFunding({ funding: "byok", ...terms });
        if (url) go(url);
        else if (!closed.current) window.location.assign("/onboarding");
      } else {
        const { url } = await client.billing.purchaseCredits({
          ...target,
          amountCents: amount,
          monthly: true,
        });
        go(url, { monthlyAmountCents: amount });
      }
    } catch (error) {
      // A second attempt can discover that the first checkout already completed.
      if (!dismissible && error instanceof ORPCError && error.code === "CONFLICT") {
        const current = await bestEffort(
          "check access after a checkout conflict",
          client.billing.refresh(),
        );
        if (closed.current) return;
        if (current?.access) {
          window.location.assign("/onboarding");
          return;
        }
      }
      toast.error(t`Could not open billing`);
    } finally {
      // Desktop opens the URL in the system browser and this page stays, so re-enable.
      setPending(false);
    }
  }
  async function openPortal() {
    setPending(true);
    try {
      go((await client.billing.portal(target)).url, "portal");
    } catch {
      toast.error(t`Could not open billing`);
    } finally {
      setPending(false);
    }
  }
  return (
    <div
      data-testid="billing-paywall"
      className="mx-auto flex min-h-dvh max-w-3xl flex-col justify-center gap-8 px-6 py-12"
    >
      {dismissible ? null : (
        <AccountMenu disabled={pending} signingOut={signingOut} onLogOut={() => void logOut()} />
      )}
      <div className="flex flex-col gap-2">
        <h1 className="text-heading1 font-medium">
          <Trans>Choose how to use Rakazo</Trans>
        </h1>
        {status.freePeriodEnded ? (
          <p className="text-body text-muted-foreground">
            <Trans>
              Thanks for being an early user. Running Rakazo in the cloud has real costs, so it's
              now paid. It's still free if you{" "}
              <a
                className="whitespace-nowrap underline underline-offset-4 hover:text-foreground"
                href={SELF_HOST_URL}
                target="_blank"
                rel="noreferrer"
              >
                self-host
              </a>
              .
            </Trans>
          </p>
        ) : null}
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <PlanCard
          title={<Trans>Your own AI</Trans>}
          titleAction={
            monthlyCents && annualCents ? (
              <ByokIntervalToggle
                monthlyCents={monthlyCents}
                annualCents={annualCents}
                value={interval}
                onChange={setByokInterval}
              />
            ) : null
          }
          price={
            tiers.length > 1 ? (
              <ByokTierSelect
                wide
                tiers={tiers}
                interval={interval}
                value={tier}
                disabled={pending}
                onChange={(next) => setTier(next.tier)}
              />
            ) : (
              <div className="flex h-12 items-center">
                {monthlyCents && annualCents ? (
                  <MonthlyPrice
                    cents={interval === "year" ? Math.round(annualCents / 12) : monthlyCents}
                  />
                ) : (
                  <p className="text-display font-medium tracking-tight">
                    {monthlyCents ? (
                      formatMonthlyPrice(monthlyCents, i18n.locale)
                    ) : (
                      <Trans>Free</Trans>
                    )}
                  </p>
                )}
              </div>
            )
          }
          detail={<Trans>Works with your ChatGPT or Claude plan.</Trans>}
          features={features}
          action={
            <Button
              className="w-full bg-background dark:bg-transparent"
              variant="outline"
              disabled={pending || !status.canManage}
              aria-label={
                status.byokPriceCents && !status.trialAvailable
                  ? t`Subscribe with your own AI`
                  : undefined
              }
              onClick={() => void choose(true)}
            >
              {!status.byokPriceCents ? (
                <Trans>Connect my own</Trans>
              ) : status.trialAvailable ? (
                <Trans>Start {trialDays}-day free trial</Trans>
              ) : (
                <Trans>Subscribe</Trans>
              )}
            </Button>
          }
        />
        <PlanCard
          title={<Trans>AI included</Trans>}
          price={
            <CreditAmountSelect
              monthly
              offered={offeredCreditAmounts(status)}
              value={amount}
              onChange={(next) => setAmount(ModelCreditAmountSchema.parse(next))}
            />
          }
          detail={<Trans>No API key needed. AI usage included.</Trans>}
          features={features}
          action={
            <Button
              className="w-full"
              disabled={pending || !status.canManage || !status.creditPurchasesEnabled}
              aria-label={t`Subscribe to AI included`}
              onClick={() => void choose(false)}
            >
              <Trans>Subscribe</Trans>
            </Button>
          }
        />
      </div>
      {billingPortalOffered(status) ? (
        <Button
          className="self-center"
          variant="ghost"
          disabled={pending}
          onClick={() => void openPortal()}
        >
          <Trans>Manage billing</Trans>
        </Button>
      ) : null}
    </div>
  );
}
