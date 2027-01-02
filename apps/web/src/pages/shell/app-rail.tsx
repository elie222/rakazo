import { Trans, useLingui } from "@lingui/react/macro";
import type { WorkspaceAppDescriptor, WorkspaceAppId } from "@rakazo/contracts";
import { workspaceAppLabel } from "@rakazo/i18n/workspace-apps";
import { Button, buttonVariants, cn, TooltipProvider } from "@rakazo/ui-web";
import { Calendar, LayoutDashboard, Mail, MessagesSquare, Table2 } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { createContext, Suspense, use, useLayoutEffect, useMemo, useRef } from "react";
import { Link, matchPath, Outlet, useLocation } from "react-router-dom";
import { IconTooltip } from "../../components/IconTooltip";
import { PageLoading } from "../../components/PageLoading";
import { WindowChrome } from "../../components/WindowChrome";
import { desktopBridge, windowChromeKind } from "../../lib/platform/desktop";
import { useQueryUserId } from "../../lib/query/query";
import type { Organization } from "../../lib/spaces/organizations";
import { switchOrganization, useOrganizations } from "../../lib/spaces/organizations";

type OpenSpaceChat = (spaceId: string, path: string) => void;

const AppRailContext = createContext<{
  apps: readonly WorkspaceAppDescriptor[];
  shown: boolean;
  openSpaceChat: RefObject<OpenSpaceChat | undefined>;
} | null>(null);

/** True when the rail is on screen from the md breakpoint up and holds the window controls there. */
export function useAppRail() {
  return use(AppRailContext)?.shown ?? false;
}

const NO_APPS: readonly WorkspaceAppDescriptor[] = [];

/** The rail's apps, for the menu that lists them where the rail is hidden. */
export function useRailApps() {
  return use(AppRailContext)?.apps ?? NO_APPS;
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
 * Chats and workspace apps share one frame, so switching between them keeps the rail in place.
 * The rail shows when at least one workspace app is enabled, or for someone in more than one
 * organization.
 */
export function AppRailLayout({ apps }: { apps: readonly WorkspaceAppDescriptor[] }) {
  const { organizations, activeOrganizationId } = useOrganizations();
  const showOrganizations = organizations.length > 1;
  const shown = apps.length > 0 || showOrganizations;
  const openSpaceChat = useRef<OpenSpaceChat | undefined>(undefined);
  const context = useMemo(() => ({ apps, shown, openSpaceChat }), [apps, shown]);
  // The same tree either way, so the rail appearing never remounts the page beside it.
  return (
    <AppRailContext value={context}>
      <div className="flex h-full min-w-0">
        {shown ? (
          <AppRail
            apps={apps}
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

/** Shorter than the app-wide delay so icon-only navigation reveals its labels promptly. */
export const SIDEBAR_TOOLTIP_DELAY_MS = 100;

/** Matches the sidebar header's 36px icon controls so the top row aligns across rail and sidebar. */
const RAIL_TILE = "app-no-drag size-9 rounded-lg focus-visible:ring-inset";

/** Only frameless DOM window controls widen the rail to 72px; macOS and web share the 52px rail. */
export function isWideAppRail(desktop = desktopBridge()) {
  return windowChromeKind(desktop) === "controls";
}

/** Narrow icon rail; on macOS the native traffic lights span past its border, while frameless controls widen it to fit. */
function AppRail({
  apps,
  organizations,
  activeOrganizationId,
  openSpaceChat,
}: {
  apps: readonly WorkspaceAppDescriptor[];
  organizations: Organization[];
  activeOrganizationId: string | null;
  openSpaceChat: RefObject<OpenSpaceChat | undefined>;
}) {
  const { t } = useLingui();
  const userId = useQueryUserId();
  const { pathname } = useLocation();
  const desktop = desktopBridge();
  const hasWindowChrome = windowChromeKind(desktop) !== "none";
  const hasApps = apps.length > 0;
  const appMeta: Record<WorkspaceAppId, { label: string; icon: ReactNode }> = {
    dashboard: {
      label: workspaceAppLabel("dashboard"),
      icon: <LayoutDashboard strokeWidth={1.75} />,
    },
    mail: { label: workspaceAppLabel("mail"), icon: <Mail strokeWidth={1.75} /> },
    calendar: { label: workspaceAppLabel("calendar"), icon: <Calendar strokeWidth={1.75} /> },
    collections: { label: workspaceAppLabel("collections"), icon: <Table2 strokeWidth={1.75} /> },
  };
  const activeAppId =
    apps.find((app) => matchPath({ path: app.webPath, end: false }, pathname) !== null)?.id ?? null;
  const railClass = isWideAppRail(desktop)
    ? "w-18 pt-5"
    : hasWindowChrome
      ? "app-rail-mac w-13 pt-5"
      : "w-13 pt-2";
  return (
    <TooltipProvider delay={SIDEBAR_TOOLTIP_DELAY_MS}>
      <nav
        data-testid="app-rail"
        aria-label={t`Sections`}
        className={`app-drag hidden shrink-0 flex-col items-center gap-1.5 overflow-y-auto border-e border-sidebar-border bg-sidebar pb-3 md:flex ${railClass}`}
      >
        {hasWindowChrome ? <WindowChrome className="mb-2" inRail /> : null}
        {organizations.map((organization) => (
          <OrganizationButton
            key={organization.id}
            organization={organization}
            current={organization.id === activeOrganizationId}
            onSwitch={() => void switchOrganization(userId, organization, openSpaceChat.current)}
          />
        ))}
        {organizations.length > 0 && hasApps ? (
          <div className="my-1 w-9 border-t border-sidebar-border" />
        ) : null}
        {hasApps ? (
          <>
            <RailLink to="/app" label={t`Chats`} active={activeAppId === null}>
              <MessagesSquare strokeWidth={1.75} />
            </RailLink>
            {apps.map((app) => {
              const meta = appMeta[app.id as WorkspaceAppId];
              return (
                <RailLink
                  key={app.id}
                  to={app.webPath}
                  label={meta.label}
                  active={activeAppId === app.id}
                >
                  {meta.icon}
                </RailLink>
              );
            })}
          </>
        ) : null}
      </nav>
    </TooltipProvider>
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
        className={`${RAIL_TILE} relative ${current ? "bg-sidebar-accent" : ""}`}
        onClick={current ? undefined : onSwitch}
      >
        <span
          aria-hidden="true"
          className={`flex size-7 items-center justify-center rounded-md text-body-sm font-medium ${current ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}
        >
          {Array.from(organization.name.trim())[0]?.toUpperCase() ?? ""}
        </span>
        <span className="sr-only">{organization.name}</span>
        {unread ? (
          <>
            <span
              aria-hidden="true"
              data-organization-unread-dot
              className="absolute end-1.5 top-1.5 size-2 rounded-full bg-unread ring-2 ring-sidebar"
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
        className={cn(
          buttonVariants({ variant: "ghost", size: "icon-lg" }),
          RAIL_TILE,
          active ? "bg-sidebar-accent text-sidebar-accent-foreground" : "text-muted-foreground",
        )}
      >
        {children}
      </Link>
    </IconTooltip>
  );
}
