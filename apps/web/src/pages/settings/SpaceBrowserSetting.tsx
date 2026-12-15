import { useLingui } from "@lingui/react/macro";
import type { ComputerBrowser } from "@rakazo/contracts";
import { computerBrowserPicker } from "@rakazo/i18n/computer-usage";
import { OptionSelect } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { SettingsGroup, SettingsRow } from "../../components/settings/SettingsRows";
import { useSave, useSpaceQueries } from "../../lib/query/query";

export function SpaceBrowserSetting() {
  const { t } = useLingui();
  const read = useSpaceQueries().spaceSettings.browser.queryOptions();
  const { data } = useQuery(read);
  const change = useSave({
    stale: [read.queryKey],
    save: (browser: ComputerBrowser | null, rpc) => rpc.spaceSettings.setBrowser({ browser }),
    failed: t`Could not change browser`,
  });
  if (!data) return null;
  const picker = computerBrowserPicker(data);
  return (
    <SettingsGroup>
      <SettingsRow
        label={picker.label}
        description={picker.detail}
        control={
          <OptionSelect
            aria-label={picker.label}
            className="w-56 max-w-full"
            value={change.pending ? (change.input ?? "default") : picker.current}
            options={picker.choices.map(({ key, label }) => ({ value: key, label }))}
            disabled={change.pending}
            onValueChange={(key) => {
              const browser = picker.pick(key);
              if (browser !== undefined && browser !== data.current) change.run(browser);
            }}
          />
        }
      />
    </SettingsGroup>
  );
}
