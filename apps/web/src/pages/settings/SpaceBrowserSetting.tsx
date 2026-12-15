import { useLingui } from "@lingui/react/macro";
import type { ComputerBrowser } from "@rakazo/contracts";
import { computerBrowserPicker } from "@rakazo/i18n/computer-usage";
import { Button, OptionSelect } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Notice } from "../../components/Notice";
import { SettingsGroup, SettingsRow } from "../../components/settings/SettingsRows";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";

export function SpaceBrowserSetting() {
  const { t } = useLingui();
  const read = useSpaceQueries().spaceSettings.browser.queryOptions();
  const { data, error, isFetching, refetch } = useQuery(read);
  const change = useSave({
    stale: [read.queryKey],
    save: (browser: ComputerBrowser | null, rpc) => rpc.spaceSettings.setBrowser({ browser }),
    failed: t`Could not change browser`,
  });
  if (data === undefined && error)
    return (
      <SettingsGroup>
        <SettingsRow
          label={t`Computer browser`}
          control={
            <Button
              variant="secondary"
              size="sm"
              disabled={isFetching}
              onClick={() => void refetch()}
            >{t`Retry`}</Button>
          }
        >
          <Notice tone="error" className="mt-2">
            {errorText(error)}
          </Notice>
        </SettingsRow>
      </SettingsGroup>
    );
  if (!data) return null;
  const picker = computerBrowserPicker(data, change);
  return (
    <SettingsGroup>
      <SettingsRow
        label={picker.label}
        description={picker.detail}
        control={
          <OptionSelect
            aria-label={picker.label}
            className="w-56 max-w-full"
            value={picker.current}
            options={picker.choices.map(({ key, label }) => ({ value: key, label }))}
            disabled={change.pending}
            onValueChange={picker.onChange}
          />
        }
      />
    </SettingsGroup>
  );
}
