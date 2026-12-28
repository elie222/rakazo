import { useLingui } from "@lingui/react/macro";
import type { ResponseStyle } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { ResponseStyleSelect } from "../../components/ResponseStyleSelect";
import { SettingsGroup, SettingsRow } from "../../components/settings/SettingsRows";
import { useSave, useSpaceQueries } from "../../lib/query/query";

export function SpaceResponseStyle() {
  const { t } = useLingui();
  const read = useSpaceQueries().spaceSettings.responseStyle.queryOptions();
  const { data } = useQuery(read);
  const change = useSave({
    stale: [read.queryKey],
    save: (style: ResponseStyle, rpc) => rpc.spaceSettings.setResponseStyle({ style }),
    failed: t`Could not change response style`,
  });
  if (!data) return null;
  return (
    <SettingsGroup>
      <SettingsRow
        label={t`Default response style`}
        description={t`Bots use this style unless you choose another in their settings. You can always ask for more detail.`}
        control={
          <ResponseStyleSelect
            scope="space"
            value={data}
            disabled={change.pending}
            onChange={(style) => void change.run(style)}
          />
        }
      />
    </SettingsGroup>
  );
}
