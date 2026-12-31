import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, Group } from "@rakazo/contracts";
import {
  BotAvatar,
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  GroupAvatar,
  toast,
} from "@rakazo/ui-web";
import { ArchiveRestore, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { useRef } from "react";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { SidebarShelf } from "./sidebar-shelf";

/** Archived chats folded at the bottom of the sidebar; Restore on hover, Delete on right-click. */
export function ArchivedChats({
  archivedBots,
  archivedGroups,
  showSpaceSearch,
  rpc,
  refreshBots,
  setDeleteTarget,
  setDeleteGroupTarget,
}: {
  archivedBots: Bot[];
  archivedGroups: Group[];
  showSpaceSearch: boolean;
  rpc: ReturnType<typeof createSpaceRpc>;
  refreshBots: (includeArchived?: boolean) => Promise<void>;
  setDeleteTarget: (bot: Bot) => void;
  setDeleteGroupTarget: (group: Group) => void;
}) {
  const { t } = useLingui();
  const restoring = useRef(new Set<string>());
  if (archivedBots.length + archivedGroups.length === 0 || showSpaceSearch) return null;
  const row = (
    key: string,
    name: string,
    avatar: ReactNode,
    restore: () => Promise<unknown>,
    /** Absent when the viewer may restore the chat but not delete it. */
    remove: (() => void) | undefined,
    canManage = true,
  ) => {
    const onRestore = async () => {
      if (restoring.current.has(key)) return;
      restoring.current.add(key);
      let restored = false;
      try {
        await restore();
        restored = true;
        await refreshBots(true);
      } catch {
        toast.error(
          restored
            ? t`Chat restored, but the list could not refresh.`
            : t`Could not restore chat. Try again.`,
        );
      } finally {
        restoring.current.delete(key);
      }
    };
    return (
      <ContextMenu key={key}>
        <ContextMenuTrigger className="group/shelf flex items-center gap-2 rounded-lg px-2.5 py-2 hover:bg-sidebar-accent">
          {avatar}
          <span className="min-w-0 flex-1 text-body text-foreground/75">
            <span className="block w-fit max-w-full truncate" dir="auto">
              {name}
            </span>
          </span>
          {canManage ? (
            <Button
              variant="ghost"
              size="xs"
              className="sr-only focus-visible:not-sr-only group-hover/shelf:not-sr-only"
              aria-label={t`Restore ${name}`}
              onClick={onRestore}
            >
              <Trans>Restore</Trans>
            </Button>
          ) : null}
        </ContextMenuTrigger>
        {canManage ? (
          <ContextMenuContent aria-label={t`Actions for ${name}`} className="w-[180px]">
            <ContextMenuItem onClick={onRestore}>
              <ArchiveRestore />
              <Trans>Restore</Trans>
            </ContextMenuItem>
            {remove ? (
              <ContextMenuItem variant="destructive" onClick={remove}>
                <Trash2 />
                <Trans>Delete</Trans>
              </ContextMenuItem>
            ) : null}
          </ContextMenuContent>
        ) : null}
      </ContextMenu>
    );
  };
  return (
    <SidebarShelf
      title={<Trans>Archived</Trans>}
      count={archivedBots.length + archivedGroups.length}
    >
      {archivedBots.map((bot) =>
        row(
          `bot:${bot.id}`,
          bot.name,
          <BotAvatar
            isPrimary={bot.isPrimary}
            avatarSet={bot.avatarSet}
            color={bot.color}
            identity={bot.id}
            size={28}
            status={bot.status}
          />,
          () => rpc.bots.restore({ botId: bot.id }),
          () => setDeleteTarget(bot),
          bot.canManageAccess ?? true,
        ),
      )}
      {archivedGroups.map((group) =>
        row(
          `group:${group.id}`,
          group.name,
          <GroupAvatar members={group.members} size={28} />,
          () => rpc.groups.restore({ groupId: group.id }),
          (group.canDelete ?? true) ? () => setDeleteGroupTarget(group) : undefined,
        ),
      )}
    </SidebarShelf>
  );
}
