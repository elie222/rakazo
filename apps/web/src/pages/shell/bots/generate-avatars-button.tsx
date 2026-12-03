import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { toast } from "@rakazo/ui-web";
import { Button } from "@rakazo/ui-web/components/ui/button";
import { useQuery } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { selectedSpaceId } from "../../../lib/query/rpc";
import { SpaceRpcProvider } from "../../../lib/query/space-rpc";
import { errorText } from "../../../lib/query/user-error";

/** Opens a new bot that makes a matching picture for every bot in the open Space. */
export function GenerateAvatarsButton({ onOpenBot }: { onOpenBot: (bot: Bot) => void }) {
  return (
    <SpaceRpcProvider spaceId={selectedSpaceId()}>
      <GenerateAvatarsEntry onOpenBot={onOpenBot} />
    </SpaceRpcProvider>
  );
}

function GenerateAvatarsEntry({ onOpenBot }: { onOpenBot: (bot: Bot) => void }) {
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
    <Button
      variant="ghost"
      size="sm"
      type="button"
      className="w-full"
      disabled={request.pending}
      onClick={() => request.run()}
    >
      <Sparkles size={14} />
      <Trans>Generate avatars</Trans>
    </Button>
  );
}
