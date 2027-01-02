import { Trans, useLingui } from "@lingui/react/macro";
import type {
  NavLink,
  SwitchableAccount,
  WorkspaceAppDescriptor,
  WorkspaceAppId,
} from "@rakazo/contracts";
import {
  ANDROID_APP_STORE_URL,
  CHANGELOG_URL,
  DESKTOP_DOWNLOAD_URL,
  IOS_APP_STORE_URL,
} from "@rakazo/contracts";
import { workspaceAppLabel } from "@rakazo/i18n/workspace-apps";
import {
  AppMarkStack,
  Button,
  buttonVariants,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@rakazo/ui-web";
import {
  BookOpen,
  Building2,
  Calendar,
  Check,
  ChevronRight,
  Download,
  ExternalLink,
  FolderOpen,
  Gauge,
  History,
  LayoutDashboard,
  LayoutTemplate,
  Link2,
  LogOut,
  Mail,
  MessageSquare,
  Monitor,
  Plug,
  Plus,
  Power,
  ScrollText,
  Server,
  Settings,
  Smartphone,
  SquareKanban,
  Table2,
  UserPlus,
  UserRound,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useSidebarUpdate } from "../../../components/DesktopUpdates";
import { IconTooltip } from "../../../components/IconTooltip";
import { desktopBridge } from "../../../lib/platform/desktop";
import type { Organization } from "../../../lib/spaces/organizations";

type Props = {
  mini?: boolean;
  name: string;
  initials: string | null;
  image?: string | null;
  logos?: Array<{ name: string; logo?: string | null }>;
  email?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onIntegrations: () => void;
  onSkills: () => void;
  onTemplates?: () => void;
  workspaceApps?: readonly WorkspaceAppDescriptor[];
  onWorkspaceApp?: (app: WorkspaceAppDescriptor) => void;
  links?: NavLink[];
  onLink?: (link: NavLink) => void;
  onArtifacts: () => void;
  onSharedPages?: () => void;
  onSettings: () => void;
  /** How much of the member's allowance is used; the Usage row shows only with one. */
  usage?: string | null;
  onUsage?: () => void;
  onInvite?: () => void;
  onFeedback?: () => void;
  onLogOut: () => void;
  signingOut: boolean;
  logOutError: string | null;
  organizations?: Organization[];
  activeOrganizationId?: string | null;
  onSwitchOrganization?: (organization: Organization) => void;
  onCreateOrganization?: () => void;
  /** Other accounts this browser is signed in to; null until known or when switching is unavailable. */
  accounts?: SwitchableAccount[] | null;
  onSwitchAccount?: (account: SwitchableAccount) => void;
  onAddAccount?: () => void;
  /** Origins of the other servers the desktop app has used; empty outside the desktop app. */
  servers?: string[];
  onSwitchServer?: (serverUrl: string) => void;
  onOpenServerWindow?: (serverUrl: string) => void;
  /** The desktop app's Quit and Stop Bots, where its menu bar is hidden. */
  onQuitAndStopBots?: () => void;
};

// Marks are 20px wide, overlap by 2px, and need 2px for the outer ring.
export function sidebarMarkCount(availableWidth: number) {
  return Math.max(0, Math.min(3, Math.floor((availableWidth - 22) / 18) + 1));
}

const UPDATE_RING_RADIUS = 16.5;
const UPDATE_RING_CIRCUMFERENCE = 2 * Math.PI * UPDATE_RING_RADIUS;

export function SidebarFooter({
  mini = false,
  name,
  initials,
  image,
  logos = [],
  email,
  open,
  onOpenChange,
  onIntegrations,
  onSkills,
  onTemplates,
  workspaceApps = [],
  onWorkspaceApp,
  links = [],
  onLink,
  onArtifacts,
  onSharedPages,
  onSettings,
  usage,
  onUsage,
  onInvite,
  onFeedback,
  onLogOut,
  signingOut,
  logOutError,
  organizations = [],
  activeOrganizationId,
  onSwitchOrganization,
  onCreateOrganization,
  accounts = null,
  onSwitchAccount,
  onAddAccount,
  servers = [],
  onSwitchServer,
  onOpenServerWindow,
  onQuitAndStopBots,
}: Props) {
  const { t } = useLingui();
  const update = useSidebarUpdate();
  const android = /Android/i.test(navigator.userAgent);
  const mobileBrowser =
    android ||
    /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  // The installed desktop app still offers the companion mobile app.
  const offerDesktop = !desktopBridge() && !mobileBrowser;
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const [markCount, setMarkCount] = useState(3);
  useLayoutEffect(() => {
    const pill = pillRef.current;
    const label = labelRef.current;
    if (!pill || !label || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const style = getComputedStyle(pill);
      const available =
        pill.clientWidth -
        Number.parseFloat(style.paddingLeft) -
        Number.parseFloat(style.paddingRight) -
        label.scrollWidth -
        Number.parseFloat(style.columnGap);
      setMarkCount(sidebarMarkCount(available));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(pill);
    observer.observe(label);
    measure();
    return () => observer.disconnect();
  }, [mini]);
  return (
    <div
      data-testid="sidebar-footer"
      className={`flex shrink-0 items-center bg-transparent ${mini ? "flex-col gap-2 px-1 py-2" : "gap-3 px-2.5 py-3"}`}
    >
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger
          data-testid="user-menu-trigger"
          aria-label={t`Account menu for ${name}`}
          className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-full border border-border bg-secondary bg-clip-padding text-body font-semibold text-secondary-foreground outline-none hover:ring-2 hover:ring-foreground/15 focus-visible:ring-2 focus-visible:ring-ring"
        >
          {image && failedImage !== image ? (
            <img
              src={image}
              alt=""
              className="size-full object-cover"
              onError={() => setFailedImage(image)}
            />
          ) : initials ? (
            initials
          ) : (
            <UserRound size={18} aria-hidden="true" />
          )}
        </PopoverTrigger>
        {open ? (
          <PopoverContent
            side="top"
            sideOffset={8}
            align="start"
            className="max-h-(--available-height) w-[295px] max-w-[calc(100vw-69px)] gap-0 overflow-y-auto p-1 *:shrink-0 data-closed:animate-none"
          >
            <AccountRow
              name={name}
              email={email}
              accounts={accounts}
              onSwitch={onSwitchAccount}
              onAdd={onAddAccount}
              servers={servers}
              onSwitchServer={onSwitchServer}
              onOpenServerWindow={onOpenServerWindow}
            />
            <OrganizationRow
              organizations={organizations}
              activeOrganizationId={activeOrganizationId}
              onSwitch={onSwitchOrganization}
              onCreate={onCreateOrganization}
            />
            {mini ? (
              <Button
                variant="ghost"
                size="lg"
                className="w-full justify-start gap-2.5 font-normal"
                onClick={onIntegrations}
              >
                <Plug className="text-muted-foreground" strokeWidth={1.75} />
                <Trans>Connect apps</Trans>
              </Button>
            ) : null}
            {usage ? (
              <Button
                variant="ghost"
                size="lg"
                className="w-full justify-start gap-2.5 font-normal"
                onClick={onUsage}
              >
                <Gauge className="text-muted-foreground" strokeWidth={1.75} />
                <Trans>Usage</Trans>
                <span className="ms-auto text-body-sm tabular-nums text-muted-foreground">
                  {usage}
                </span>
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="lg"
              className="w-full justify-start gap-2.5 font-normal"
              aria-label={t`Settings`}
              onClick={onSettings}
            >
              <Settings className="text-muted-foreground" strokeWidth={1.75} />
              <Trans>Settings</Trans>
            </Button>
            <Button
              variant="ghost"
              size="lg"
              className="w-full justify-start gap-2.5 font-normal"
              onClick={onSkills}
            >
              <ScrollText className="text-muted-foreground" strokeWidth={1.75} />
              <Trans>Skills</Trans>
            </Button>
            {onTemplates ? (
              <Button
                variant="ghost"
                size="lg"
                className="w-full justify-start gap-2.5 font-normal"
                onClick={onTemplates}
              >
                <LayoutTemplate className="text-muted-foreground" strokeWidth={1.75} />
                <Trans>Bot templates</Trans>
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="lg"
              className="w-full justify-start gap-2.5 font-normal"
              onClick={onArtifacts}
            >
              <FolderOpen className="text-muted-foreground" strokeWidth={1.75} />
              <Trans>Artifacts</Trans>
            </Button>
            {onSharedPages ? (
              <Button
                variant="ghost"
                size="lg"
                className="w-full justify-start gap-2.5 font-normal"
                onClick={onSharedPages}
              >
                <BookOpen className="text-muted-foreground" strokeWidth={1.75} />
                <Trans>Pages shared with you</Trans>
              </Button>
            ) : null}
            {/* From md up the rail opens workspace apps, so only the phone drawer lists them here. */}
            {onWorkspaceApp
              ? workspaceApps.map((app) => {
                  const id = app.id as WorkspaceAppId;
                  return (
                    <Button
                      key={app.id}
                      variant="ghost"
                      size="lg"
                      className="w-full justify-start gap-2.5 font-normal md:hidden"
                      onClick={() => onWorkspaceApp(app)}
                    >
                      {id === "dashboard" ? (
                        <LayoutDashboard className="text-muted-foreground" strokeWidth={1.75} />
                      ) : id === "mail" ? (
                        <Mail className="text-muted-foreground" strokeWidth={1.75} />
                      ) : id === "calendar" ? (
                        <Calendar className="text-muted-foreground" strokeWidth={1.75} />
                      ) : (
                        <Table2 className="text-muted-foreground" strokeWidth={1.75} />
                      )}
                      {workspaceAppLabel(id)}
                    </Button>
                  );
                })
              : null}
            {links.map((link) => (
              <Button
                key={link.id}
                variant="ghost"
                size="lg"
                className="w-full justify-start gap-2.5 font-normal"
                onClick={() => onLink?.(link)}
              >
                <Link2 className="text-muted-foreground" strokeWidth={1.75} />
                {link.label}
              </Button>
            ))}
            <div className="my-1 border-t border-border" />
            <a
              className={`${buttonVariants({ variant: "ghost", size: "lg" })} w-full justify-start gap-2.5 font-normal`}
              href={
                offerDesktop
                  ? DESKTOP_DOWNLOAD_URL
                  : android
                    ? ANDROID_APP_STORE_URL
                    : IOS_APP_STORE_URL
              }
              target="_blank"
              rel="noreferrer"
            >
              {offerDesktop ? (
                <>
                  <Monitor className="text-muted-foreground" strokeWidth={1.75} />
                  <Trans>Get the desktop app</Trans>
                </>
              ) : (
                <>
                  <Smartphone className="text-muted-foreground" strokeWidth={1.75} />
                  <Trans>Get the mobile app</Trans>
                </>
              )}
            </a>
            {onInvite ? (
              <Button
                variant="ghost"
                size="lg"
                className="w-full justify-start gap-2.5 font-normal"
                onClick={onInvite}
              >
                <UserPlus className="text-muted-foreground" strokeWidth={1.75} />
                <Trans>Invite friends</Trans>
              </Button>
            ) : null}
            <a
              className={`${buttonVariants({ variant: "ghost", size: "lg" })} w-full justify-start gap-2.5 font-normal`}
              href="https://github.com/elie222/rakazo/blob/main/docs/self-host.md"
              target="_blank"
              rel="noreferrer"
            >
              <BookOpen className="text-muted-foreground" strokeWidth={1.75} />
              <Trans>Docs</Trans>
            </a>
            <a
              className={`${buttonVariants({ variant: "ghost", size: "lg" })} w-full justify-start gap-2.5 font-normal`}
              href={CHANGELOG_URL}
              target="_blank"
              rel="noreferrer"
            >
              <History className="text-muted-foreground" strokeWidth={1.75} />
              <Trans>Changelog</Trans>
            </a>
            {onFeedback ? (
              <Button
                variant="ghost"
                size="lg"
                className="w-full justify-start gap-2.5 font-normal"
                onClick={onFeedback}
              >
                <MessageSquare className="text-muted-foreground" strokeWidth={1.75} />
                <Trans>Send feedback</Trans>
              </Button>
            ) : null}
            <div className="my-1 border-t border-border" />
            <Button
              variant="ghost"
              size="lg"
              className="w-full justify-start gap-2.5 font-normal"
              disabled={signingOut}
              onClick={onLogOut}
            >
              <LogOut className="text-muted-foreground" strokeWidth={1.75} />
              {accounts?.length ? <Trans>Log out of all accounts</Trans> : <Trans>Log out</Trans>}
            </Button>
            {logOutError ? (
              <p role="alert" className="px-2.5 pt-1 pb-2 text-body-sm text-destructive">
                {logOutError}
              </p>
            ) : null}
            {onQuitAndStopBots ? (
              <>
                <div className="my-1 border-t border-border" />
                <Button
                  variant="ghost"
                  size="lg"
                  className="w-full justify-start gap-2.5 font-normal"
                  onClick={onQuitAndStopBots}
                >
                  <Power className="text-muted-foreground" strokeWidth={1.75} />
                  <Trans>Quit and stop bots</Trans>
                </Button>
              </>
            ) : null}
          </PopoverContent>
        ) : null}
      </Popover>
      {!mini ? (
        <Button
          variant="secondary"
          ref={pillRef}
          onClick={onIntegrations}
          size="lg"
          className="min-w-0 flex-1 justify-between border-border"
        >
          <span ref={labelRef} className="flex min-w-0 items-center gap-2">
            <Plug className="text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
            <span className="truncate">
              <Trans>Connect apps</Trans>
            </span>
          </span>
          <AppMarkStack
            marks={logos.slice(0, markCount)}
            size={20}
            // The secondary button's surface, at rest and on hover.
            ringClassName="ring-secondary group-hover/button:ring-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)]"
          />
        </Button>
      ) : null}
      {update.available ? <SidebarUpdateButton update={update} /> : null}
    </div>
  );
}

function SidebarUpdateButton({ update }: { update: ReturnType<typeof useSidebarUpdate> }) {
  const { t } = useLingui();
  const inProgress = update.downloading || update.installing;
  const percent = update.percent ?? 0;
  const label = update.downloading
    ? t`Downloading update… ${percent}%`
    : update.installing
      ? t`Restarting to update…`
      : t`Install update`;
  const dashOffset = UPDATE_RING_CIRCUMFERENCE * (1 - percent / 100);
  return (
    <IconTooltip label={label}>
      <Button
        size="icon-lg"
        variant={inProgress ? "secondary" : "default"}
        className={
          inProgress
            ? "relative cursor-default rounded-full hover:bg-secondary active:translate-y-0"
            : "rounded-full"
        }
        aria-label={label}
        aria-busy={inProgress || undefined}
        aria-disabled={inProgress || undefined}
        disabled={update.busy}
        onClick={inProgress ? undefined : update.install}
      >
        {inProgress ? (
          <svg
            viewBox="0 0 36 36"
            className={
              update.downloading
                ? "pointer-events-none absolute inset-0 size-full -rotate-90"
                : "pointer-events-none absolute inset-0 size-full motion-safe:animate-spin"
            }
            aria-hidden="true"
          >
            <circle
              cx="18"
              cy="18"
              r={UPDATE_RING_RADIUS}
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.15"
              strokeWidth="2.5"
            />
            {update.downloading ? (
              <circle
                cx="18"
                cy="18"
                r={UPDATE_RING_RADIUS}
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap={percent > 0 ? "round" : "butt"}
                strokeDasharray={UPDATE_RING_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
                className="transition-[stroke-dashoffset] duration-300 ease-out"
              />
            ) : (
              <circle
                cx="18"
                cy="18"
                r={UPDATE_RING_RADIUS}
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeDasharray="34 70"
              />
            )}
          </svg>
        ) : null}
        <Download aria-hidden="true" />
      </Button>
    </IconTooltip>
  );
}

/**
 * Who is signed in. Its submenu lists the other accounts this browser is signed in to, once the
 * server can switch accounts, and in the desktop app the other servers it has used; with neither
 * it only names the account.
 */
function AccountRow({
  name,
  email,
  accounts,
  onSwitch,
  onAdd,
  servers,
  onSwitchServer,
  onOpenServerWindow,
}: {
  name: string;
  email?: string;
  accounts: SwitchableAccount[] | null;
  onSwitch?: (account: SwitchableAccount) => void;
  onAdd?: () => void;
  servers: string[];
  onSwitchServer?: (serverUrl: string) => void;
  onOpenServerWindow?: (serverUrl: string) => void;
}) {
  const { t } = useLingui();
  const switchesAccounts = accounts !== null && onAdd !== undefined;
  const identity = (
    <span className="min-w-0 text-start">
      <span className="block truncate text-body font-medium">{name}</span>
      {email && email !== name ? (
        <span className="block truncate text-label text-muted-foreground">{email}</span>
      ) : null}
    </span>
  );
  if (!switchesAccounts && servers.length === 0) {
    return (
      <div
        data-testid="account-menu-header"
        className="mb-1 min-w-0 border-b border-border px-2.5 py-2.5"
      >
        {identity}
      </div>
    );
  }
  return (
    <>
      <Popover>
        <PopoverTrigger
          openOnHover
          delay={100}
          aria-label={
            switchesAccounts
              ? t`Switch accounts, signed in as ${email ?? name}`
              : t`Switch servers, signed in as ${email ?? name}`
          }
          data-testid="account-menu-header"
          render={
            <Button
              variant="ghost"
              className="h-auto w-full justify-between gap-2.5 px-2.5 py-2 font-normal"
            />
          }
        >
          {identity}
          <ChevronRight className="text-muted-foreground" strokeWidth={1.75} />
        </PopoverTrigger>
        <PopoverContent
          side="right"
          align="start"
          sideOffset={4}
          className="max-h-(--available-height) w-64 gap-0 overflow-y-auto p-1 *:shrink-0"
        >
          <Button
            variant="ghost"
            aria-current="true"
            className="h-auto w-full justify-between gap-2.5 px-2.5 py-2 font-normal"
          >
            {identity}
            <Check aria-hidden="true" strokeWidth={1.75} />
          </Button>
          {(accounts ?? []).map((account) => (
            <Button
              key={account.id}
              variant="ghost"
              className="h-auto w-full justify-start px-2.5 py-2 font-normal"
              onClick={() => onSwitch?.(account)}
            >
              <span className="min-w-0 text-start">
                <span className="block truncate text-body">{account.name || account.email}</span>
                {account.name && account.name !== account.email ? (
                  <span className="block truncate text-label text-muted-foreground">
                    {account.email}
                  </span>
                ) : null}
              </span>
            </Button>
          ))}
          {servers.length > 0 ? <div className="my-1 border-t border-border" /> : null}
          {servers.map((server) => (
            <div key={server} className="flex items-center">
              <Button
                variant="ghost"
                size="lg"
                className="min-w-0 flex-1 justify-start gap-2.5 font-normal"
                onClick={() => onSwitchServer?.(server)}
              >
                <Server className="text-muted-foreground" strokeWidth={1.75} />
                <span className="min-w-0 truncate">{new URL(server).host}</span>
              </Button>
              {onOpenServerWindow ? (
                <IconTooltip label={t`Open in new window`}>
                  <Button
                    variant="ghost"
                    size="icon-lg"
                    aria-label={t`Open ${new URL(server).host} in a new window`}
                    onClick={() => onOpenServerWindow(server)}
                  >
                    <ExternalLink
                      aria-hidden="true"
                      className="text-muted-foreground"
                      strokeWidth={1.75}
                    />
                  </Button>
                </IconTooltip>
              ) : null}
            </div>
          ))}
          {switchesAccounts ? (
            <>
              <div className="my-1 border-t border-border" />
              <Button
                variant="ghost"
                size="lg"
                className="w-full justify-start gap-2.5 font-normal"
                onClick={onAdd}
              >
                <Plus className="text-muted-foreground" strokeWidth={1.75} />
                <Trans>Add another account</Trans>
              </Button>
            </>
          ) : null}
        </PopoverContent>
      </Popover>
      <div className="my-1 border-t border-border" />
    </>
  );
}

/** The organization in use; its submenu switches to another or starts a new one. */
function OrganizationRow({
  organizations,
  activeOrganizationId,
  onSwitch,
  onCreate,
}: {
  organizations: Organization[];
  activeOrganizationId?: string | null;
  onSwitch?: (organization: Organization) => void;
  onCreate?: () => void;
}) {
  const active = organizations.find((organization) => organization.id === activeOrganizationId);
  if (!active) return null;
  return (
    <>
      <Popover>
        <PopoverTrigger
          openOnHover
          delay={100}
          data-testid="organization-menu-trigger"
          render={
            <Button
              variant="ghost"
              size="lg"
              className="w-full justify-start gap-2.5 font-normal"
            />
          }
        >
          <Building2 className="text-muted-foreground" strokeWidth={1.75} />
          <span className="min-w-0 truncate">{active.name}</span>
          <ChevronRight className="ms-auto text-muted-foreground" strokeWidth={1.75} />
        </PopoverTrigger>
        <PopoverContent
          side="right"
          align="start"
          sideOffset={4}
          className="max-h-(--available-height) w-60 gap-0 overflow-y-auto p-1 *:shrink-0"
        >
          {organizations.map((organization) => {
            const current = organization.id === active.id;
            return (
              <Button
                key={organization.id}
                variant="ghost"
                aria-current={current ? "true" : undefined}
                size="lg"
                className="w-full justify-between gap-2.5 font-normal"
                onClick={() => onSwitch?.(organization)}
              >
                <span className="min-w-0 truncate">{organization.name}</span>
                {current ? <Check aria-hidden="true" strokeWidth={1.75} /> : null}
              </Button>
            );
          })}
          {onCreate ? (
            <>
              <div className="my-1 border-t border-border" />
              <Button
                variant="ghost"
                size="lg"
                className="w-full justify-start gap-2.5 font-normal"
                onClick={onCreate}
              >
                <Plus className="text-muted-foreground" strokeWidth={1.75} />
                <Trans>New organization</Trans>
              </Button>
            </>
          ) : null}
        </PopoverContent>
      </Popover>
      <div className="my-1 border-t border-border" />
    </>
  );
}
