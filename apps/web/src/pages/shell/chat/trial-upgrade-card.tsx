import { Trans, useLingui } from "@lingui/react/macro";
import { ownKeySubscriptionCents } from "@rakazo/core";
import { formatBillingAmount } from "@rakazo/i18n/billing";
import { Button } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { useState } from "react";
import { BuiCard } from "../../../components/ai/primitives";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { queryClient, useSave, useSpaceQueries } from "../../../lib/query/query";
import { useSpaceRpc } from "../../../lib/query/space-rpc";

/** Inline card prompting a trialing user to start their paid plan when media generation is blocked. */
export function TrialUpgradeCard() {
  const { t, i18n } = useLingui();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const queries = useSpaceQueries();
  const rpc = useSpaceRpc();
  const statusQuery = useQuery(
    { ...queries.billing.status.queryOptions(), queryFn: () => rpc.billing.status() },
    queryClient,
  );
  const billing = statusQuery.data;
  const startPlan = useSave<undefined, unknown>({
    save: async (_input, client) => {
      const next = await client.billing.endTrial();
      queryClient.setQueryData(queries.billing.status.queryKey(), next);
      return next;
    },
    failed: t`Could not update billing`,
    onSaved: () => {
      void queryClient.invalidateQueries({ queryKey: queries.billing.status.queryKey() });
    },
  });

  const active = billing?.state === "active";
  const canStartNow =
    billing?.state === "trialing" && !billing.cancelAtPeriodEnd && Boolean(billing.canEndTrial);
  const ownKeyCents = billing ? ownKeySubscriptionCents(billing) : null;
  const price = ownKeyCents ? formatBillingAmount(ownKeyCents, "usd", i18n.locale) : null;

  return (
    <BuiCard data-testid="trial-upgrade-card" className="w-[420px] max-w-full px-[18px] py-[14px]">
      {active ? (
        <div className="flex items-center gap-2 text-body-sm text-muted-foreground">
          <Check className="size-4 shrink-0" aria-hidden="true" />
          <Trans>Plan started</Trans>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="text-body-sm text-foreground/90">
            <Trans>Image and video generation starts with the paid plan.</Trans>
          </div>
          {canStartNow ? (
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={startPlan.pending}
                onClick={() => setConfirmOpen(true)}
              >
                <Trans>Start plan now</Trans>
              </Button>
            </div>
          ) : billing?.state === "trialing" && billing.storeManaged ? (
            <p className="text-label text-muted-foreground">
              <Trans>Start your plan in the mobile app's Billing settings.</Trans>
            </p>
          ) : billing && !billing.canManage ? (
            <p className="text-label text-muted-foreground">
              <Trans>Ask your workspace owner to start the paid plan.</Trans>
            </p>
          ) : null}
        </div>
      )}
      <ConfirmDialog
        open={confirmOpen}
        onCancel={() => setConfirmOpen(false)}
        variant="default"
        title={<Trans>Start your plan now?</Trans>}
        description={
          price ? (
            <Trans>Your trial ends and your card is charged {price} today.</Trans>
          ) : (
            <Trans>Your trial ends and your card is charged today.</Trans>
          )
        }
        confirmDisabled={startPlan.pending}
        onConfirm={() => {
          setConfirmOpen(false);
          startPlan.run(undefined);
        }}
        confirmLabel={<Trans>Start plan</Trans>}
      />
    </BuiCard>
  );
}
