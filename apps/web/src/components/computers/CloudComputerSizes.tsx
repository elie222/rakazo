import { Trans, useLingui } from "@lingui/react/macro";
import type { ComputerSize, ComputerSizeSetting, SettingsScope } from "@rakazo/contracts";
import { applySavedComputerSize, ComputerSizeSchema, computerSizeChoice } from "@rakazo/contracts";
import { writeSaved } from "@rakazo/core/query";
import { computerSizeLabel } from "@rakazo/i18n/computer-usage";
import { Button, OptionSelect } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { SettingsGroup, SettingsRow } from "../settings/SettingsRows";

const SAME_AS_ACCOUNT = "account";

export function useCloudComputers(scope: SettingsScope = "account") {
  return useQuery(useSpaceQueries().cloudComputers.size.get.queryOptions({ input: { scope } }));
}

/** The size the user's bots' computers start at, in every Space that sets none of its own. */
export function CloudComputerSizes({ onUpgrade }: { onUpgrade?: () => void }) {
  const { data, error, isFetching, refetch } = useCloudComputers();
  if (!data && error) {
    return (
      <SettingsGroup data-testid="cloud-computers">
        <SettingsRow
          label={
            <p className="text-destructive" role="alert">
              <Trans>Could not load</Trans>
            </p>
          }
          control={
            <Button
              variant="secondary"
              size="sm"
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              <Trans>Retry</Trans>
            </Button>
          }
        />
      </SettingsGroup>
    );
  }
  if (!data) return null;
  return (
    <SettingsGroup data-testid="cloud-computers">
      <ComputerSizeRow scope="account" setting={data} onUpgrade={onUpgrade} />
    </SettingsGroup>
  );
}

/**
 * The "Computer size" row for the account, or for the bound Space, where it can follow the
 * account until changed. Place it in a `SettingsGroup`.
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
  });
  const { available } = setting;
  // A plan that grew to include the size chosen above it no longer needs the upgrade prompt.
  const overPlan = beyondPlan && !available.includes(beyondPlan) ? beyondPlan : null;
  // A pending return to "Same as yours" saves null, which shows as that choice right away.
  const shown = overPlan ?? (change.pending ? (change.input ?? null) : setting.size);
  const sameAsAccount = t`Same as yours`;
  const label = t`Computer size`;

  return (
    <SettingsRow
      label={<p>{label}</p>}
      control={
        setting.canManage ? (
          <OptionSelect
            className="w-auto min-w-32 shrink-0"
            size="sm"
            aria-label={label}
            data-testid={`computer-size-${scope}`}
            value={shown ?? SAME_AS_ACCOUNT}
            options={[
              ...(scope === "space" ? [{ value: SAME_AS_ACCOUNT, label: sameAsAccount }] : []),
              ...ComputerSizeSchema.options.map((size) => ({
                value: size,
                label: computerSizeLabel(size),
              })),
            ]}
            disabled={change.pending}
            onValueChange={(value) => {
              change.reset();
              setChanged(false);
              if (value === SAME_AS_ACCOUNT) {
                setBeyondPlan(null);
                if (setting.savedSize !== null || setting.size !== null) change.run(null);
                return;
              }
              const size = ComputerSizeSchema.parse(value);
              const choice = computerSizeChoice(size, setting, available);
              setBeyondPlan(choice === "upgrade" ? size : null);
              if (choice === "save") change.run(size);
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
      {change.error ? (
        <p className="mt-2 text-body-sm text-destructive" role="alert">
          <Trans>Could not change computer size</Trans>
        </p>
      ) : null}
    </SettingsRow>
  );
}
