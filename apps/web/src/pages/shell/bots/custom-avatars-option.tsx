import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { chatThreadKey, composerDraftKey } from "@rakazo/core";
import { avatarSetRequest } from "@rakazo/i18n/avatar-set-request";
import { toast } from "@rakazo/ui-web";
import { ToggleGroupItem } from "@rakazo/ui-web/components/ui/toggle-group";
import { useQuery } from "@tanstack/react-query";
import { replaceComposerDraft } from "../../../lib/composer/composer-draft";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { selectedSpaceId } from "../../../lib/query/rpc";
import { SpaceRpcProvider } from "../../../lib/query/space-rpc";
import { errorText } from "../../../lib/query/user-error";

/** The bot style option that opens a new bot with a request for a matching picture set ready to send. */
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
    save: async (_, rpc) => {
      const bot = await rpc.botAvatars.createDesigner();
      // Saved here, not on the open, so the request is waiting even if the screen closed meanwhile.
      replaceComposerDraft(
        chatThreadKey(composerDraftKey({ botId: bot.id }), bot.threadId),
        i18n._(avatarSetRequest),
        [],
      );
      return bot;
    },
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
