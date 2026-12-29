import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { Megaphone } from "lucide-react";
import { IconTooltip } from "../../../components/IconTooltip";
import { useSpaceQueries } from "../../../lib/query/query";

export function SidebarAnnouncements({
  mini = false,
  onNavigate,
  onCloseMobileSidebar,
}: {
  mini?: boolean;
  onNavigate: (path: string) => void;
  onCloseMobileSidebar: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const feed = useQuery(queries.announcements.list.queryOptions());
  const canManage = feed.data?.canManage === true;
  const hasItems = (feed.data?.items.length ?? 0) > 0;
  if (!canManage && !hasItems) return null;
  const unread = (feed.data?.unreadCount ?? 0) > 0;
  const open = () => {
    onCloseMobileSidebar();
    onNavigate("/app/announcements");
  };
  const label = t`Announcements`;
  const button = (
    <button
      type="button"
      data-testid="sidebar-announcements"
      onClick={open}
      className={`relative flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-start hover:bg-sidebar-accent ${
        mini ? "justify-center px-0" : ""
      }`}
    >
      <Megaphone className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      {mini ? null : (
        <span className={`min-w-0 flex-1 truncate ${unread ? "font-medium" : ""}`}>
          <Trans>Announcements</Trans>
        </span>
      )}
      {unread ? (
        <span
          data-testid="sidebar-announcements-unread"
          className="size-2 shrink-0 rounded-full bg-unread"
        >
          <span className="sr-only">
            <Trans> (unread)</Trans>
          </span>
        </span>
      ) : null}
    </button>
  );
  return mini ? <IconTooltip label={label}>{button}</IconTooltip> : button;
}
