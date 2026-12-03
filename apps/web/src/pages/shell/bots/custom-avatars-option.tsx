import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { toast } from "@rakazo/ui-web";
import { ToggleGroupItem } from "@rakazo/ui-web/components/ui/toggle-group";
import { useQuery } from "@tanstack/react-query";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { selectedSpaceId } from "../../../lib/query/rpc";
import { SpaceRpcProvider } from "../../../lib/query/space-rpc";
import { errorText } from "../../../lib/query/user-error";

/** The bot style option that opens a new bot to make a matching picture for every bot in the open Space. */
export function CustomAvatarsOption({ onOpenBot }: { onOpenBot: (bot: Bot) => void }) {
  return (
    <SpaceRpcProvider spaceId={selectedSpaceId()}>
      <CustomAvatarsItem onOpenBot={onOpenBot} />
    </SpaceRpcProvider>
  );
}

function CustomAvatarsItem({ onOpenBot }: { onOpenBot: (bot: Bot) => void }) {
  const queries = useSpaceQueries();
  const available = useQuery(queries.botAvatars.generation.queryOptions()).data?.available;
  const request = useSave({
    save: (_, rpc) => rpc.botAvatars.requestSet(),
    onSaved: onOpenBot,
    onFailed: (error) => toast.error(errorText(error, t`Couldn't start generating avatars`)),
    closesScreen: true,
  });
  if (!available) return null;
  return (
    <ToggleGroupItem value="custom" disabled={request.pending} onClick={() => request.run()}>
      <Trans>Custom</Trans>
    </ToggleGroupItem>
  );
}
