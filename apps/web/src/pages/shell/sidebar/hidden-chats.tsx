import { Trans, useLingui } from "@lingui/react/macro";
import type { Space } from "@rakazo/contracts";
import { BotAvatar, Button } from "@rakazo/ui-web";
import { SidebarShelf } from "./sidebar-shelf";
import type { SetChatHidden } from "./use-chat-hidden";

/** Bots kept out of the chat list. They stay silent; opening one here is the only way to see it. */
export function HiddenChats({
  hidden,
  showSpaceSearch,
  setHidden,
  openSpaceChat,
}: {
  hidden: Space["bots"];
  showSpaceSearch: boolean;
  setHidden: SetChatHidden;
  openSpaceChat: (spaceId: string, path: string) => void;
}) {
  const { t } = useLingui();
  if (hidden.length === 0 || showSpaceSearch) return null;
  return (
    <SidebarShelf title={<Trans>Hidden</Trans>} count={hidden.length}>
      {hidden.map((bot) => (
        <div
          key={bot.id}
          className="group/shelf flex items-center gap-2 rounded-lg px-2.5 py-1 hover:bg-sidebar-accent"
        >
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg py-1 text-start"
            onClick={() => openSpaceChat(bot.spaceId, `/app/${bot.id}`)}
          >
            <BotAvatar
              avatarSet={bot.avatarSet}
              color={bot.color}
              identity={bot.id}
              size={28}
              status={bot.status}
            />
            <span className="min-w-0 flex-1 truncate text-body text-foreground/75" dir="auto">
              {bot.name}
            </span>
          </button>
          <Button
            variant="ghost"
            size="xs"
            className="sr-only focus-visible:not-sr-only group-hover/shelf:not-sr-only"
            aria-label={t`Show ${bot.name}`}
            onClick={() => setHidden(bot, false)}
          >
            <Trans>Show</Trans>
          </Button>
        </div>
      ))}
    </SidebarShelf>
  );
}
