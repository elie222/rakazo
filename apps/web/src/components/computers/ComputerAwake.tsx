import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { AwakeHours } from "@rakazo/contracts";
import { awakeChoices } from "@rakazo/i18n/computer-usage";
import { OptionSelect, toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { computerUpdates } from "../../lib/computers/computer-updates";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { SettingsRow } from "../settings/SettingsRows";

export function ComputerAwake({ botId }: { botId: string }) {
  const { t } = useLingui();
  const read = useSpaceQueries().computer.status.queryOptions({ input: { botId } });
  const { data, refetch, isError } = useQuery(read);
  const until = data?.awakeUntil;
  useEffect(
    () =>
      computerUpdates.subscribe(() => {
        void refetch();
      }),
    [refetch],
  );
  useTimeout(
    () => {
      void refetch();
    },
    until && Date.parse(until) > Date.now() ? Date.parse(until) - Date.now() : null,
    until,
  );
  const change = useSave({
    save: ({ computerId, hours }: { computerId: string; hours: AwakeHours }, rpc) =>
      rpc.computer.keepAwake({ botId, computerId, hours }),
    stale: [read.queryKey],
    onFailed: (error) => toast.error(errorText(error, t`Could not change automatic sleep`)),
  });
  const computerId = data?.computerId;
  if (isError || data?.botId !== botId || !computerId || until === undefined) return null;
  const choices = awakeChoices(until);
  return (
    <SettingsRow
      label={choices.label}
      description={choices.detail}
      control={
        <OptionSelect
          aria-label={choices.label}
          size="sm"
          value={until ? null : "0"}
          placeholder={choices.current}
          options={choices.options}
          disabled={change.pending}
          onValueChange={(value) => {
            const option = choices.options.find((o) => o.value === value);
            if (option) change.run({ computerId, hours: option.hours });
          }}
        />
      }
    />
  );
}
