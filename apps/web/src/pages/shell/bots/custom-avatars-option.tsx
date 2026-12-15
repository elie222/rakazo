import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { canCreateAvatarDesigner } from "@rakazo/contracts";
import { avatarDesignerRequest } from "@rakazo/core";
import { avatarRequestText } from "@rakazo/i18n/avatar-label";
import { toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { readComposerDraft, replaceComposerDraft } from "../../../lib/composer/composer-draft";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { selectedSpaceId } from "../../../lib/query/rpc";
import { SpaceRpcProvider } from "../../../lib/query/space-rpc";
import { errorText } from "../../../lib/query/user-error";
import { CustomAvatarAction } from "./avatar-pack-picker";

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
  const read = queries.botAvatars.generation.queryOptions();
  const generation = useQuery(read);
  const request = useSave({
    save: (_, rpc) =>
      avatarDesignerRequest(
        read.queryKey,
        avatarRequestText(),
        (input) => rpc.botAvatars.createDesigner(input),
        readComposerDraft,
        (key, text) => replaceComposerDraft(key, text, []),
      ),
    onSaved: ({ bot, draftSaved }) => {
      onOpenBot(bot);
      if (!draftSaved) toast(t`This draft will be lost if you reload the page.`);
    },
    onFailed: (error) => toast.error(errorText(error, t`Couldn't start generating avatars`)),
    closesScreen: true,
  });
  if (!canCreateAvatarDesigner(generation.data)) return null;
  return (
    <CustomAvatarAction disabled={request.pending} onClick={() => request.run()}>
      <Trans>Generate a matching set</Trans>
    </CustomAvatarAction>
  );
}
