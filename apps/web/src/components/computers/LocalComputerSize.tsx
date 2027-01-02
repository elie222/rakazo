import { Trans, useLingui } from "@lingui/react/macro";
import type { LocalComputerSize as Size } from "@rakazo/contracts";
import { OptionSelect } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { SettingsGroup, SettingsRow } from "../settings/SettingsRows";

const DEFAULT = "default";

export function useLocalComputerSize() {
  return useQuery(useSpaceQueries().localComputers.size.get.queryOptions());
}

/** The size this account's bots' VMs start at; nothing where its bots have no VM to size. */
export function LocalComputerSize() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const { data } = useLocalComputerSize();
  const [changed, setChanged] = useState(false);
  const change = useSave({
    save: (size: Partial<Size>, rpc) => rpc.localComputers.size.set(size),
    write: (_saved, size, set) =>
      set(
        queries.localComputers.size.get.queryKey(),
        (current) => current && { ...current, saved: { ...current.saved, ...size } },
      ),
    stale: [queries.localComputers.size.key()],
    onSaved: () => setChanged(true),
    failed: t`Could not change computer size`,
  });
  if (!data) return null;
  const { options } = data;
  const size = { ...data.saved, ...(change.pending ? change.input : undefined) };
  return (
    <SettingsGroup title={<Trans>Bot computers</Trans>} data-testid="local-computer-size">
      <SizeRow
        label={t`Memory per computer`}
        value={size.memoryGb}
        offered={options.memoryGb}
        fallback={options.defaults.memoryGb}
        text={(gb) => t`${gb} GB`}
        disabled={change.pending}
        onChange={(memoryGb) => change.run({ memoryGb })}
      />
      <SizeRow
        label={t`CPUs per computer`}
        value={size.cpus}
        offered={options.cpus}
        fallback={options.defaults.cpus}
        text={String}
        disabled={change.pending}
        onChange={(cpus) => change.run({ cpus })}
      />
      {changed ? (
        <p className="px-4 py-3 text-body-sm text-muted-foreground" role="status">
          <Trans>Applies on next start.</Trans>
        </p>
      ) : null}
    </SettingsGroup>
  );
}

function SizeRow({
  label,
  value,
  offered,
  fallback,
  text,
  disabled,
  onChange,
}: {
  label: string;
  value: number | null;
  offered: number[];
  /** What applies while nothing is chosen, when it is known. */
  fallback: number | null;
  text: (value: number) => string;
  disabled: boolean;
  onChange: (value: number | null) => void;
}) {
  const { t } = useLingui();
  const size = fallback === null ? null : text(fallback);
  return (
    <SettingsRow
      label={<p>{label}</p>}
      control={
        <OptionSelect
          className="w-56 max-w-full"
          aria-label={label}
          value={value === null ? DEFAULT : String(value)}
          options={[
            { value: DEFAULT, label: size ? t`Default (${size})` : t`Default` },
            ...offered.map((option) => ({ value: String(option), label: text(option) })),
          ]}
          disabled={disabled}
          onValueChange={(next) => onChange(next === DEFAULT ? null : Number(next))}
        />
      }
    />
  );
}
