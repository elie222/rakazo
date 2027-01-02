import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, LocalComputerSizeSetting, LocalComputerSize as Size } from "@rakazo/contracts";
import { cn, Field, FieldLabel, OptionSelect } from "@rakazo/ui-web";
import type { DataTag, QueryKey } from "@tanstack/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useId, useState } from "react";
import { computerUpdates } from "../../lib/computers/computer-updates";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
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
  if (!data) return null;
  return (
    <SettingsGroup title={<Trans>Bot computers</Trans>} data-testid="local-computer-size">
      <SizeRows
        setting={data}
        readKey={queries.localComputers.size.get.queryKey()}
        save={(size, rpc) => rpc.localComputers.size.set(size)}
        memoryLabel={t`Memory per computer`}
        cpusLabel={t`CPUs per computer`}
      />
    </SettingsGroup>
  );
}

/** The size one bot's own computer starts at: rows for the bot's settings. */
export function BotComputerSize({
  bot,
}: {
  bot: Pick<Bot, "id" | "computerMode" | "conversationMode">;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const client = useQueryClient();
  const input = { botId: bot.id };
  const enabled = bot.computerMode === "dedicated" && bot.conversationMode === "shared";
  const read = queries.computer.localSize.get;
  const { data } = useQuery(read.queryOptions({ input, enabled }));
  // The save changes the bot, and a share form with an older copy of it is refused.
  const alsoStale = [queries.bots.getAccess.key({ input })];
  const readAgain = useEffectEvent(() => {
    for (const queryKey of [read.key({ input }), ...alsoStale])
      void client.invalidateQueries({ queryKey });
  });
  // Another editor's save arrives as this signal.
  useEffect(() => computerUpdates.subscribe(() => readAgain()), []);
  if (!enabled || !data) return null;
  return (
    <SizeRows
      inPanel
      setting={data}
      readKey={read.queryKey({ input })}
      alsoStale={alsoStale}
      save={(size, rpc) => rpc.computer.localSize.set({ ...input, ...size })}
      memoryLabel={t`Computer memory`}
      cpusLabel={t`Computer CPUs`}
    />
  );
}

function SizeRows({
  setting,
  readKey,
  alsoStale = [],
  save,
  memoryLabel,
  cpusLabel,
  inPanel = false,
}: {
  setting: LocalComputerSizeSetting;
  readKey: DataTag<QueryKey, LocalComputerSizeSetting | null, Error>;
  alsoStale?: QueryKey[];
  save: (size: Partial<Size>, rpc: RpcClient) => Promise<unknown>;
  memoryLabel: string;
  cpusLabel: string;
  /** Laid out like the other rows of a bot's settings, whose card has its own padding. */
  inPanel?: boolean;
}) {
  const { t } = useLingui();
  const [changed, setChanged] = useState(false);
  const change = useSave({
    save,
    write: (_saved, size, set) =>
      set(readKey, (current) => current && { ...current, saved: { ...current.saved, ...size } }),
    stale: [readKey, ...alsoStale],
    onSaved: () => setChanged(true),
    failed: t`Could not change computer size`,
  });
  const { options } = setting;
  const size = { ...setting.saved, ...(change.pending ? change.input : undefined) };
  return (
    <>
      <SizeRow
        label={memoryLabel}
        value={size.memoryGb}
        offered={options.memoryGb}
        fallback={options.defaults.memoryGb}
        text={(gb) => t`${gb} GB`}
        disabled={change.pending}
        inPanel={inPanel}
        onChange={(memoryGb) => change.run({ memoryGb })}
      />
      <SizeRow
        label={cpusLabel}
        value={size.cpus}
        offered={options.cpus}
        fallback={options.defaults.cpus}
        text={String}
        disabled={change.pending}
        inPanel={inPanel}
        onChange={(cpus) => change.run({ cpus })}
      />
      {changed ? (
        <p
          className={cn("text-body-sm text-muted-foreground", inPanel ? "pb-3" : "px-4 py-3")}
          role="status"
        >
          <Trans>Applies on next start.</Trans>
        </p>
      ) : null}
    </>
  );
}

function SizeRow({
  label,
  value,
  offered,
  fallback,
  text,
  disabled,
  inPanel,
  onChange,
}: {
  label: string;
  value: number | null;
  offered: number[];
  /** What applies while nothing is chosen, when it is known. */
  fallback: number | null;
  text: (value: number) => string;
  disabled: boolean;
  inPanel: boolean;
  onChange: (value: number | null) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const size = fallback === null ? null : text(fallback);
  const control = (
    <OptionSelect
      id={id}
      className={inPanel ? "w-fit max-w-2/3" : "w-56 max-w-full"}
      aria-label={label}
      value={value === null ? DEFAULT : String(value)}
      options={[
        { value: DEFAULT, label: size ? t`Default (${size})` : t`Default` },
        ...offered.map((option) => ({ value: String(option), label: text(option) })),
      ]}
      disabled={disabled}
      onValueChange={(next) => onChange(next === DEFAULT ? null : Number(next))}
    />
  );
  if (!inPanel) return <SettingsRow label={<p>{label}</p>} control={control} />;
  return (
    <Field orientation="horizontal" className="min-h-12 justify-between gap-3">
      <FieldLabel htmlFor={id} className="font-normal text-foreground">
        {label}
      </FieldLabel>
      {control}
    </Field>
  );
}
