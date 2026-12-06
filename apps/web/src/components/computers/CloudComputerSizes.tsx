import { Trans, useLingui } from "@lingui/react/macro";
import type { ComputerSize, ComputerSizeSetting, SettingsScope } from "@rakazo/contracts";
import {
  applySavedComputerSize,
  computerSizeOptions,
  pickComputerSize,
  SAME_AS_ACCOUNT_SIZE,
} from "@rakazo/contracts";
import { writeSaved } from "@rakazo/core/query";
import { computerSizeLabel } from "@rakazo/i18n/computer-usage";
import { Button, OptionSelect } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { Notice } from "../Notice";
import { SettingsRow } from "../settings/SettingsRows";

export function useCloudComputers(scope: SettingsScope = "account") {
  return useQuery(useSpaceQueries().cloudComputers.size.get.queryOptions({ input: { scope } }));
}

/**
 * The size the user's bots' computers start at, in every Space that sets none of its own: a row
 * for the parent's group.
 */
export function CloudComputerSizes({ onUpgrade }: { onUpgrade?: () => void }) {
  const { data, error, isFetching, refetch } = useCloudComputers();
  if (!data && error) {
    return (
      <div data-slot="settings-row" className="px-4 py-3">
        <Notice tone="error">
          <Trans>Could not load</Trans>
          <Button
            variant="secondary"
            size="xs"
            className="ms-2"
            disabled={isFetching}
            onClick={() => void refetch()}
          >
            <Trans>Retry</Trans>
          </Button>
        </Notice>
      </div>
    );
  }
  if (!data) return null;
  return <ComputerSizeRow scope="account" setting={data} onUpgrade={onUpgrade} />;
}

/**
 * The size row for the account, under its cloud computer's provider, or for the bound Space,
 * where it follows the account until changed. Place it in a `SettingsGroup`.
 */
export function ComputerSizeRow({
  scope,
  setting,
  onUpgrade,
}: {
  scope: SettingsScope;
  setting: ComputerSizeSetting;
  onUpgrade?: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  // A size above the plan is chosen only to see that it needs an upgrade; nothing is saved.
  const [beyondPlan, setBeyondPlan] = useState<ComputerSize | null>(null);
  const [changed, setChanged] = useState(false);
  const change = useSave({
    stale: [queries.cloudComputers.size.key()],
    save: async (size: ComputerSize | null, rpc) => {
      const saved = await rpc.cloudComputers.size.set({ scope, size });
      await writeSaved(
        queryClient,
        queries.cloudComputers.size.get.queryKey({ input: { scope } }),
        (current) => applySavedComputerSize(current, size),
      );
      return saved;
    },
    onSaved: () => setChanged(true),
    failed: t`Could not change computer size`,
  });
  const { available } = setting;
  // A plan that grew to include the size chosen above it no longer needs the upgrade prompt.
  const overPlan = beyondPlan && !available.includes(beyondPlan) ? beyondPlan : null;
  // A pending return to "Same as yours" saves null, which shows as that choice right away.
  const shown = overPlan ?? (change.pending ? (change.input ?? null) : setting.size);
  const sameAsAccount = t`Same as yours`;
  // Beside the provider the account row needs no more; a Space's settings name the computer.
  const label = scope === "account" ? t`Size` : t`Computer size`;

  return (
    <SettingsRow
      label={<p>{label}</p>}
      control={
        setting.canManage ? (
          <OptionSelect
            className="w-56 max-w-full"
            aria-label={label}
            data-testid={`computer-size-${scope}`}
            value={shown ?? SAME_AS_ACCOUNT_SIZE}
            options={computerSizeOptions(scope).map((value) => ({
              value,
              label: value === SAME_AS_ACCOUNT_SIZE ? sameAsAccount : computerSizeLabel(value),
            }))}
            disabled={change.pending}
            onValueChange={(value) => {
              change.reset();
              setChanged(false);
              const pick = pickComputerSize(value, setting);
              setBeyondPlan(pick.kind === "upgrade" ? pick.size : null);
              if (pick.kind === "save") change.run(pick.size);
            }}
          />
        ) : (
          <span className="text-body text-muted-foreground">
            {setting.size ? computerSizeLabel(setting.size) : sameAsAccount}
          </span>
        )
      }
    >
      {overPlan ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-body-sm text-muted-foreground">
            <Trans>Your plan does not include this size.</Trans>
          </p>
          {onUpgrade ? (
            <Button variant="secondary" size="sm" onClick={onUpgrade}>
              <Trans>Upgrade</Trans>
            </Button>
          ) : null}
        </div>
      ) : null}
      {changed ? (
        <p className="mt-2 text-body-sm text-muted-foreground" role="status">
          <Trans>Applies on next start.</Trans>
        </p>
      ) : null}
    </SettingsRow>
  );
}
