import { Trans, useLingui } from "@lingui/react/macro";
import type { BillingStatus, ByokInterval, ByokTier } from "@rakazo/contracts";
import { billingPortalOffered, paymentOverdue } from "@rakazo/contracts";
import { formatBillingPrice } from "@rakazo/i18n/billing";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Button, Input } from "@rakazo/ui-web";
import { Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AccountMenu } from "../../components/account/AccountMenu";
import type { BillingTarget } from "../../components/billing/CreditChoice";
import { CreditChoice } from "../../components/billing/CreditChoice";
import { Notice } from "../../components/Notice";
import { useSignOut } from "../../lib/auth/sign-out";
import { useCopyText } from "../../lib/copy-text";
import { desktopBridge } from "../../lib/platform/desktop";
import type { RpcClient } from "../../lib/query/rpc";
import { useEventListener } from "../../lib/use-event-listener";
import { AuthFrame, submitClass } from "./Auth";

export function PaywallPage({
  status,
  client,
  dismissible = false,
  initialTier,
  initialInterval,
  onDesktopCheckout,
}: {
  status: BillingStatus;
  /** The space `status` was read for, so a choice bills the organization whose prices show. */
  client: RpcClient;
  /** Opened from the app rather than required, so it closes instead of logging out. */
  dismissible?: boolean;
  initialTier?: ByokTier;
  initialInterval?: ByokInterval;
  onDesktopCheckout?: (monthlyAmountCents?: number) => void;
}) {
  const [checkout, setCheckout] = useState<string>();
  function openBilling(url: string, target: BillingTarget) {
    if (desktopBridge()) {
      onDesktopCheckout?.(typeof target === "object" ? target.monthlyAmountCents : undefined);
      if (target !== "portal") {
        setCheckout(url);
        return;
      }
    }
    window.location.assign(url);
  }
  if (checkout)
    return <DesktopCheckout url={checkout} client={client} back={() => setCheckout(undefined)} />;
  // A new plan would bill beside the overdue one, so only the billing portal is offered.
  return status.funding !== undefined && !(paymentOverdue(status) && !dismissible) ? (
    <CreditChoice
      key={`${initialTier ?? ""}:${initialInterval ?? ""}`}
      status={status}
      client={client}
      openBilling={openBilling}
      dismissible={dismissible}
      initialTier={initialTier}
      initialInterval={initialInterval}
    />
  ) : (
    <LegacyPaywallPage status={status} client={client} openBilling={openBilling} />
  );
}

function DesktopCheckout({
  url,
  client,
  back,
}: {
  url: string;
  client: RpcClient;
  back: () => void;
}) {
  const { t } = useLingui();
  const [copied, copy, copyFailed] = useCopyText();
  const [launch, setLaunch] = useState<"opening" | "failed" | "opened">("opening");
  const started = useRef(false);
  function track(step: Parameters<RpcClient["analytics"]["desktopCheckout"]>[0]["step"]) {
    void bestEffort("report checkout handoff", client.analytics.desktopCheckout({ step }));
  }
  async function open(retry: boolean) {
    setLaunch("opening");
    const bridge = desktopBridge();
    try {
      if (bridge?.openCheckout) {
        const opened = await bridge.openCheckout(url);
        setLaunch(opened ? "opened" : "failed");
        track(!opened ? "failed" : retry ? "reopened" : "opened");
      } else {
        window.location.assign(url);
        track("unconfirmed");
        setLaunch("opened");
      }
    } catch {
      setLaunch("failed");
      track("failed");
    }
  }
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    track("created");
    void open(false);
  }, []);
  useEventListener(window, "focus", () => track("returned"), { once: true });
  return (
    <AuthFrame
      title={
        launch === "failed" ? (
          <Trans>Couldn’t open your browser</Trans>
        ) : (
          <Trans>Finish checkout in your browser</Trans>
        )
      }
      onSubmit={(event) => {
        event.preventDefault();
        if (launch !== "opening") void open(true);
      }}
    >
      <div className="flex w-full flex-col gap-2">
        <Button type="submit" size="xl" disabled={launch === "opening"}>
          <Trans>Open checkout</Trans>
        </Button>
        <Button
          type="button"
          size="xl"
          variant="outline"
          onClick={async () => {
            if (await copy(url)) track("copied");
          }}
        >
          {copied ? <Trans>Copied</Trans> : <Trans>Copy checkout link</Trans>}
        </Button>
        {copyFailed && (
          <Input
            readOnly
            value={url}
            onFocus={(event) => event.currentTarget.select()}
            aria-label={t`Checkout link`}
          />
        )}
        <Button type="button" variant="ghost" onClick={back}>
          <Trans>Back to plans</Trans>
        </Button>
      </div>
    </AuthFrame>
  );
}

function LegacyPaywallPage({
  status,
  client,
  openBilling,
}: {
  status: BillingStatus;
  client: RpcClient;
  openBilling: (url: string, target: BillingTarget) => void;
}) {
  const { t, i18n } = useLingui();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { signingOut, logOut } = useSignOut("/sign-in", setError);
  // An overdue subscription resumes from the portal; a new checkout would bill twice.
  const resumable = paymentOverdue(status);
  const showCheckout = status.canManage && !resumable;
  const showPortal = billingPortalOffered(status);

  async function open(target: "checkout" | "portal") {
    if (pending || signingOut) return;
    setPending(true);
    setError(null);
    try {
      const { url } = await client.billing[target](
        desktopBridge() ? { client: "desktop" } : undefined,
      );
      openBilling(url, target);
    } catch {
      setError(t`Could not open billing`);
    } finally {
      // Desktop opens the URL in the system browser and this page stays, so re-enable.
      setPending(false);
    }
  }

  const trialDays = status.trialDays;
  const included = [
    t`Bots with their own computer and browser`,
    t`Routines that run while you're away`,
    t`Any model, with your own key`,
    t`Web, desktop and mobile apps`,
  ];
  const title = resumable
    ? t`Payment failed`
    : status.canManage && status.price
      ? formatBillingPrice(status.price, i18n.locale || "en")
      : t`Subscription required`;

  return (
    <AuthFrame
      title={title}
      onSubmit={(event) => {
        event.preventDefault();
        if (showCheckout) void open("checkout");
        else if (showPortal) void open("portal");
      }}
    >
      <div data-testid="billing-paywall" className="flex w-full flex-col items-center">
        {status.trialCardBlocked ? (
          <Notice tone="warning" className="mb-4 w-full">
            <Trans>
              That card isn’t eligible for a free trial, so your trial was cancelled at $0. Choose a
              plan below to subscribe immediately.
            </Trans>
          </Notice>
        ) : null}
        {error ? (
          <p role="alert" className="mb-3 w-full text-body text-destructive">
            {error}
          </p>
        ) : null}
        {status.canManage && !resumable ? (
          <ul className="mb-9 flex flex-col gap-3 text-body-lg">
            {included.map((item) => (
              <li key={item} className="flex items-center gap-3">
                <Check aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                {item}
              </li>
            ))}
          </ul>
        ) : null}
        {showCheckout ? (
          <Button type="submit" size="xl" disabled={pending || signingOut} className={submitClass}>
            {status.trialAvailable ? (
              <Trans>Start {trialDays}-day free trial</Trans>
            ) : (
              <Trans>Subscribe</Trans>
            )}
          </Button>
        ) : null}
        {showPortal ? (
          <Button
            type="button"
            size="xl"
            variant={showCheckout ? "secondary" : "default"}
            disabled={pending || signingOut}
            className={submitClass}
            onClick={() => void open("portal")}
          >
            <Trans>Manage billing</Trans>
          </Button>
        ) : null}
        <AccountMenu disabled={pending} signingOut={signingOut} onLogOut={() => void logOut()} />
      </div>
    </AuthFrame>
  );
}
