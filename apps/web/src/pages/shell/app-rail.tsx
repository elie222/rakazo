import { Button, buttonVariants } from "@autobots/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { MessagesSquare, SquareKanban } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { createContext, Suspense, use, useLayoutEffect, useMemo, useRef } from "react";
import { Link, Outlet, useMatch } from "react-router-dom";
import { IconTooltip } from "../../components/IconTooltip";
import { PageLoading } from "../../components/PageLoading";
import { WindowChrome } from "../../components/WindowChrome";
import { desktopBridge } from "../../lib/platform/desktop";
import { useQueryUserId } from "../../lib/query/query";
import type { Organization } from "../../lib/spaces/organizations";
import { switchOrganization, useOrganizations } from "../../lib/spaces/organizations";

type OpenSpaceChat = (spaceId: string, path: string) => void;

const AppRailContext = createContext<{
  shown: boolean;
  openSpaceChat: RefObject<OpenSpaceChat | undefined>;
} | null>(null);

/** True when the rail is on screen from the md breakpoint up and holds the window controls there. */
export function useAppRail() {
  return use(AppRailContext)?.shown ?? false;
}

/** Lets the rail switch organizations in place while this shell is open. */
export function useRailSpaceSwitch(openSpaceChat: OpenSpaceChat) {
  const rail = use(AppRailContext);
  useLayoutEffect(() => {
    if (!rail) return;
    rail.openSpaceChat.current = openSpaceChat;
    return () => {
      if (rail.openSpaceChat.current === openSpaceChat) rail.openSpaceChat.current = undefined;
    };
  }, [rail, openSpaceChat]);
}

/**
 * Chats and Board share one frame, so switching between them keeps the rail in place. The rail
 * shows with the board, or for someone in more than one organization.
 */
export function AppRailLayout({ boardEnabled }: { boardEnabled: boolean }) {
  const { organizations, activeOrganizationId } = useOrganizations();
  const showOrganizations = organizations.length > 1;
  const shown = boardEnabled || showOrganizations;
  const openSpaceChat = useRef<OpenSpaceChat | undefined>(undefined);
  const context = useMemo(() => ({ shown, openSpaceChat }), [shown]);
  // The same tree either way, so the rail appearing never remounts the page beside it.
  return (
    <AppRailContext value={context}>
      <div className="flex h-full min-w-0">
        {shown ? (
          <AppRail
            boardEnabled={boardEnabled}
            organizations={showOrganizations ? organizations : []}
            activeOrganizationId={activeOrganizationId}
            openSpaceChat={openSpaceChat}
          />
        ) : null}
        <div className="h-full min-w-0 flex-1">
          {/* A page still loading leaves the rail on screen instead of blanking the window. */}
          <Suspense fallback={shown ? null : <PageLoading />}>
            <Outlet />
          </Suspense>
        </div>
      </div>
    </AppRailContext>
  );
}

/** As wide as the macOS window controls, which sit at its top on desktop. */
function AppRail({
  boardEnabled,
  organizations,
  activeOrganizationId,
  openSpaceChat,
}: {
  boardEnabled: boolean;
  organizations: Organization[];
  activeOrganizationId: string | null;
  openSpaceChat: RefObject<OpenSpaceChat | undefined>;
}) {
  const { t } = useLingui();
  const userId = useQueryUserId();
  // Matched like the route itself, so a trailing slash still marks the Board.
  const onBoard = useMatch("/app/board") !== null;
  return (
    <nav
      data-testid="app-rail"
      aria-label={t`Sections`}
      className="app-drag hidden w-18 shrink-0 flex-col items-center gap-2 overflow-y-auto border-e border-sidebar-border bg-sidebar pt-5 pb-3 md:flex"
    >
      {desktopBridge() ? <WindowChrome className="mb-2" /> : null}
      {organizations.map((organization) => (
        <OrganizationButton
          key={organization.id}
          organization={organization}
          current={organization.id === activeOrganizationId}
          onSwitch={() => void switchOrganization(userId, organization, openSpaceChat.current)}
        />
      ))}
      {organizations.length > 0 && boardEnabled ? (
        <div className="my-1 w-8 border-t border-sidebar-border" />
      ) : null}
      {boardEnabled ? (
        <>
          <RailLink to="/app" label={t`Chats`} active={!onBoard}>
            <MessagesSquare strokeWidth={1.75} />
          </RailLink>
          <RailLink to="/app/board" label={t`Board`} active={onBoard}>
            <SquareKanban strokeWidth={1.75} />
          </RailLink>
        </>
      ) : null}
    </nav>
  );
}

function OrganizationButton({
  organization,
  current,
  onSwitch,
}: {
  organization: Organization;
  current: boolean;
  onSwitch: () => void;
}) {
  const unread = !current && organization.hasUnread === true;
  return (
    <IconTooltip label={organization.name} side="inline-end">
      <Button
        variant="ghost"
        size="icon-lg"
        aria-current={current ? "true" : undefined}
        className={`app-no-drag relative ${current ? "bg-sidebar-accent" : ""}`}
        onClick={current ? undefined : onSwitch}
      >
        <span
          aria-hidden="true"
          className={`flex size-7 items-center justify-center rounded-md text-body font-medium ${current ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}
        >
          {Array.from(organization.name.trim())[0]?.toUpperCase() ?? ""}
        </span>
        <span className="sr-only">{organization.name}</span>
        {unread ? (
          <>
            <span
              aria-hidden="true"
              data-organization-unread-dot
              className="absolute end-0.5 top-0.5 size-2 rounded-full bg-unread ring-2 ring-sidebar"
            />
            <span className="sr-only">
              <Trans> (unread)</Trans>
            </span>
          </>
        ) : null}
      </Button>
    </IconTooltip>
  );
}

function RailLink({
  to,
  label,
  active,
  children,
}: {
  to: string;
  label: string;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <IconTooltip label={label} side="inline-end">
      <Link
        to={to}
        aria-label={label}
        aria-current={active ? "page" : undefined}
        className={buttonVariants({
          variant: "ghost",
          size: "icon-lg",
          className: `app-no-drag ${active ? "bg-sidebar-accent text-sidebar-accent-foreground" : "text-muted-foreground"}`,
        })}
      >
        {children}
      </Link>
    </IconTooltip>
  );
}
