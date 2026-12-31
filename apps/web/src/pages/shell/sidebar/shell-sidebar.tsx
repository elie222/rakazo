import { useLingui } from "@lingui/react/macro";
import type {
  Bot,
  Group,
  Me,
  NavLink,
  SwitchableAccount,
  WorkspaceAppDescriptor,
} from "@rakazo/contracts";
import { MAX_SIGNED_IN_ACCOUNTS } from "@rakazo/contracts";
import { accountDisplay } from "@rakazo/core";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Sidebar,
  TooltipProvider,
} from "@rakazo/ui-web";
import { Search, SlidersHorizontal } from "lucide-react";
import type { ReactNode, Ref, UIEvent } from "react";
import { lazy, Suspense, useEffect, useState } from "react";
import { PasskeyOffer } from "../../../components/account/PasskeyOffer";

const ProductChangelogCard = lazy(() =>
  import("../../../components/account/ProductChangelogCard").then((m) => ({
    default: m.ProductChangelogCard,
  })),
);

import { useUsageHint } from "../../../components/billing/PlanUsage";
import { useBilling } from "../../../components/billing/SubscriptionGate";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { ErrorBoundary, SectionLoadFailed } from "../../../components/ErrorBoundary";
import {
  addAccount,
  fetchSwitchableAccounts,
  switchAccount,
} from "../../../lib/auth/account-switching";
import { useSignOut } from "../../../lib/auth/sign-out";
import { desktopBridge } from "../../../lib/platform/desktop";
import { lazyComponent } from "../../../lib/platform/preload-recovery";
import type { BotsSidebarDensity } from "../../../lib/preferences/bots-sidebar-density-pref";
import type { SpaceQueries } from "../../../lib/query/query";
import { useQueryUserId } from "../../../lib/query/query";
import type { RpcClient } from "../../../lib/query/rpc";
import { switchOrganization, useOrganizations } from "../../../lib/spaces/organizations";
import { SpaceSearchResults } from "../../space/SpaceSearch";
import { isWideAppRail, SIDEBAR_TOOLTIP_DELAY_MS, useAppRail, useRailApps } from "../app-rail";
import type { ChatMenuState } from "../chat/chat-context-menu";
import { CreateOrganizationDialog, InviteDialog } from "../organization-dialogs";
import type { Panel } from "../right-panel-state";
import type { SettingsSection } from "../shell-overlay-url";
import { SidebarFooter } from "./sidebar-footer";
import { SidebarHeader } from "./sidebar-header";
import { SidebarPins } from "./sidebar-pins";
import { useDragEdgeScroll } from "./use-drag-edge-scroll-lazy";
import type { SidebarSearch } from "./use-sidebar-search";

const PointAskOffer = lazyComponent(() => import("./PointAskOffer").then((m) => m.PointAskOffer));

const OnboardingChecklist = lazyComponent(() =>
  import("../../../components/account/OnboardingChecklist").then((m) => m.OnboardingChecklist),
);

const ActivityList = lazyComponent(() =>
  import("../../space/ActivityList").then((m) => m.ActivityList),
);

const FeedbackDialog = lazyComponent(() =>
  import("../../../components/account/FeedbackDialog").then((m) => m.FeedbackDialog),
);

const WhatsNewDialog = lazyComponent(() =>
  import("../../../components/account/WhatsNewDialog").then((m) => m.WhatsNewDialog),
);

/** Focuses the search box once it renders, its text selected so typing replaces it. */
export function focusSidebarSearch() {
  requestAnimationFrame(() => {
    const input = document.querySelector<HTMLInputElement>('input[name="sidebar-search"]');
    input?.focus();
    input?.select();
  });
}

/**
 * Chromium keeps the top fade drawn when collapsing sections shrinks a scrolled list until it no
 * longer scrolls; replaying the fade's scroll-driven animations lets it settle at the top.
 */
function resetFadeWhenUnscrollable(event: UIEvent<HTMLDivElement>) {
  const list = event.currentTarget;
  if (list.scrollHeight > list.clientHeight) return;
  for (const animation of list.getAnimations()) {
    animation.cancel();
    animation.play();
  }
}

type User = { name?: string | null; email?: string; image?: string | null };

/** The bots sidebar: a drawer on phones, collapsible to icons elsewhere. */
export function ShellSidebar({
  scrollRef,
  isMobile,
  mobileOpen,
  setMobileOpen,
  density,
  collapsed,
  mini,
  setCollapsedPref,
  createMenuOpen,
  setCreateMenuOpen,
  search,
  bots,
  groups,
  collapsedSidebarSections,
  toggleSidebarSection,
  setPanel,
  navigate,
  openNewSection,
  setNewSpaceOpen,
  openAgentImport,
  setCreateBotOpen,
  chatMenu,
  pins,
  roster,
  archived,
  footerLogos,
  user,
  changelog,
  billingEnabled,
  navLinks,
  openSettings,
  openIntegrations,
  openSkills,
  openTemplates,
  openSpaceChat,
}: {
  scrollRef: Ref<HTMLDivElement>;
  isMobile: boolean;
  mobileOpen: boolean;
  setMobileOpen: (open: boolean) => void;
  density: BotsSidebarDensity;
  collapsed: boolean;
  mini: boolean;
  setCollapsedPref: (collapsed: boolean) => void;
  createMenuOpen: boolean;
  setCreateMenuOpen: (open: boolean) => void;
  search: SidebarSearch;
  bots: Bot[];
  groups: Group[];
  collapsedSidebarSections: ReadonlySet<string>;
  toggleSidebarSection: (key: string) => void;
  setPanel: (panel: Panel) => void;
  navigate: (path: string) => void;
  openNewSection: () => void;
  setNewSpaceOpen: (open: boolean) => void;
  openAgentImport: () => void;
  setCreateBotOpen: (open: boolean) => void;
  chatMenu: ChatMenuState;
  pins?: {
    rpc: RpcClient;
    queries: SpaceQueries;
    enabled: boolean;
    onOpenPage: (pageId: string) => void;
  };
  roster: ReactNode;
  archived: ReactNode;
  footerLogos: Array<{ name: string; logo?: string | null }>;
  user: User | undefined;
  changelog?: { me: Me | null | undefined; rpc: RpcClient; onMeUpdated: (next: Me) => void };
  billingEnabled?: boolean;
  navLinks: NavLink[];
  openSettings: (section: SettingsSection) => void;
  openIntegrations: () => void;
  openSkills: () => void;
  openTemplates: () => void;
  openSpaceChat: (spaceId: string, path: string) => void;
}) {
  const { t } = useLingui();
  const rail = useAppRail();
  const wideRail = isWideAppRail();
  const [onboardingVisible, setOnboardingVisible] = useState(true);
  const workspaceApps = useRailApps();
  const dragEdgeScroll = useDragEdgeScroll();
  const {
    query,
    setQuery,
    searchOpen,
    setSearchOpen,
    searchHits,
    searchLoading,
    searchError,
    retrySearch,
    showSpaceSearch,
    jumpToSearchHit,
    activityMode,
    toggleActivityMode,
    activityFilters,
    setActivityFilters,
    activityFiltersExpanded,
    setActivityFiltersExpanded,
    activityFiltersId,
    activityFilterCount,
  } = search;
  return (
    <>
      <button
        type="button"
        aria-label={t`Close navigation`}
        aria-hidden={mobileOpen ? undefined : true}
        inert={mobileOpen ? undefined : true}
        tabIndex={mobileOpen ? undefined : -1}
        onClick={() => setMobileOpen(false)}
        className={`absolute inset-y-0 end-0 start-[min(calc(100%-48px),316px)] z-30 bg-overlay transition-opacity duration-150 ease-out motion-reduce:transition-none md:hidden ${
          mobileOpen ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
      />
      <TooltipProvider delay={SIDEBAR_TOOLTIP_DELAY_MS}>
        <Sidebar
          collapsible={isMobile ? "none" : "icon"}
          side={document.documentElement.dir === "rtl" ? "right" : "left"}
          data-testid="bots-sidebar"
          data-space-switch="sidebar"
          inert={isMobile && !mobileOpen ? true : undefined}
          aria-hidden={isMobile && !mobileOpen ? true : undefined}
          data-bots-sidebar-density={density}
          data-collapsed={collapsed ? "true" : "false"}
          className={
            isMobile
              ? `absolute inset-y-0 start-0 z-40 flex w-[calc(100%-48px)] max-w-[316px] shrink-0 flex-col border-e border-sidebar-border bg-sidebar transition-transform duration-200 ease-out motion-reduce:transition-none ${mobileOpen ? "translate-x-0" : "-translate-x-full rtl:translate-x-full"}`
              : // The sidebar is fixed to the window edge, so it steps aside for the rail there.
                `h-full overflow-hidden border-sidebar-border ${
                  rail
                    ? wideRail
                      ? "data-[side=left]:left-18 data-[side=right]:right-18"
                      : "data-[side=left]:left-13 data-[side=right]:right-13"
                    : ""
                }`
          }
        >
          <SidebarHeader
            mini={mini}
            createMenuOpen={createMenuOpen}
            setCreateMenuOpen={setCreateMenuOpen}
            activityMode={activityMode}
            toggleActivityMode={toggleActivityMode}
            searchOpen={searchOpen}
            onSearch={() => {
              if (searchOpen) {
                if (activityMode) setActivityFilters({ ...activityFilters, query: "" });
                else setQuery("");
                setSearchOpen(false);
                return;
              }
              setSearchOpen(true);
              focusSidebarSearch();
            }}
            setBotsSidebarCollapsedPref={setCollapsedPref}
            bots={bots}
            setMobileSidebarOpen={setMobileOpen}
            setPanel={setPanel}
            navigate={navigate}
            openNewSection={openNewSection}
            setNewSpaceOpen={setNewSpaceOpen}
            openAgentImport={openAgentImport}
            setCreateBotOpen={setCreateBotOpen}
          />
          {mini ||
          !(
            searchOpen ||
            query ||
            (activityMode && (activityFilterCount > 0 || activityFiltersExpanded))
          ) ? null : (
            <InputGroup
              data-testid="sidebar-search"
              className="mx-2.5 mb-3 w-auto rounded-xl bg-card dark:bg-input border border-border text-muted-foreground focus-within:border-ring"
            >
              <InputGroupAddon>
                <Search size={16} strokeWidth={1.8} aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                value={activityMode ? activityFilters.query : query}
                onChange={(e) => {
                  if (activityMode)
                    setActivityFilters({ ...activityFilters, query: e.target.value });
                  else setQuery(e.target.value);
                }}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Escape" ||
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229
                  )
                    return;
                  // Handled here, so an open phone drawer stays open for this keypress.
                  event.preventDefault();
                  if (activityMode) setActivityFilters({ ...activityFilters, query: "" });
                  else setQuery("");
                  setSearchOpen(false);
                }}
                placeholder={activityMode ? t`Search runs` : t`Search`}
                aria-label={activityMode ? t`Search runs` : t`Search`}
                autoComplete="off"
                name="sidebar-search"
              />
              {activityMode ? (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-sm"
                    aria-label={t`Filters`}
                    aria-expanded={activityFiltersExpanded}
                    aria-controls={activityFiltersId}
                    onClick={() => setActivityFiltersExpanded((expanded) => !expanded)}
                    className="relative rounded-lg"
                  >
                    <SlidersHorizontal size={16} aria-hidden="true" />
                    {activityFilterCount > 0 ? (
                      <span
                        data-testid="activity-filter-indicator"
                        aria-hidden="true"
                        className="absolute end-1 top-1 size-1.5 rounded-full bg-primary"
                      />
                    ) : null}
                  </InputGroupButton>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
          )}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: drag handlers only observe roster/pin HTML5 drags so the list can edge-scroll; rows keep the keyboard Move to path. */}
          <div
            ref={scrollRef}
            onScroll={resetFadeWhenUnscrollable}
            onDragStart={dragEdgeScroll.onDragStart}
            onDragOver={dragEdgeScroll.onDragOver}
            onDragLeave={dragEdgeScroll.onDragLeave}
            onDrop={dragEdgeScroll.onDrop}
            className="rk-scroll scroll-fade-y scroll-fade-12 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2.5 pb-2.5"
          >
            {showSpaceSearch && !mini ? (
              <SpaceSearchResults
                hits={searchHits}
                loading={searchLoading}
                error={searchError}
                onRetry={retrySearch}
                onSelect={(hit) => jumpToSearchHit(hit)}
                chatMenu={chatMenu}
              />
            ) : activityMode && !mini ? (
              <Suspense fallback={null}>
                <ActivityList
                  bots={bots}
                  groups={groups}
                  toggledSections={collapsedSidebarSections}
                  onToggleSection={toggleSidebarSection}
                  onOpenBot={(bot) => {
                    setMobileOpen(false);
                    navigate(`/app/${bot.id}`);
                  }}
                  onOpenGroup={(group) => {
                    setMobileOpen(false);
                    navigate(`/app/g/${group.id}`);
                  }}
                  filters={activityFilters}
                  onFiltersChange={setActivityFilters}
                  filtersExpanded={activityFiltersExpanded}
                  filtersId={activityFiltersId}
                  onOpenRun={(run) => {
                    setMobileOpen(false);
                    const path = run.groupId ? `/app/g/${run.groupId}` : `/app/${run.botId}`;
                    navigate(
                      run.waitingMessageId
                        ? `${path}?m=${encodeURIComponent(run.waitingMessageId)}`
                        : path,
                    );
                  }}
                />
              </Suspense>
            ) : (
              <>
                {pins ? (
                  <SidebarPins
                    rpc={pins.rpc}
                    queries={pins.queries}
                    enabled={pins.enabled}
                    includeCollections
                    mini={mini}
                    onNavigate={navigate}
                    onOpenPage={pins.onOpenPage}
                    onCloseMobileSidebar={() => setMobileOpen(false)}
                  />
                ) : null}
                {roster}
                {!mini ? (
                  <div className="mt-auto flex shrink-0 flex-col pt-2 empty:hidden">{archived}</div>
                ) : null}
              </>
            )}
          </div>
          <div className={mini ? "hidden" : "flex flex-col gap-2"}>
            <ErrorBoundary fallback={<SectionLoadFailed />}>
              <Suspense>
                <OnboardingChecklist
                  shown={!mini && (!isMobile || mobileOpen)}
                  onVisibleChange={setOnboardingVisible}
                  onWriteMessage={() => setMobileOpen(false)}
                  onOpenIntegrations={() => {
                    setMobileOpen(false);
                    openIntegrations();
                  }}
                  onOpenRoutines={() => {
                    setMobileOpen(false);
                    if (window.location.pathname.includes("/groups/") && bots[0]) {
                      navigate(`/app/${bots[0].id}`);
                    }
                    setPanel("routines");
                  }}
                  onCreateBot={() => {
                    setMobileOpen(false);
                    setCreateBotOpen(true);
                  }}
                />
              </Suspense>
            </ErrorBoundary>
            <PasskeyOffer />
            {desktopBridge()?.pointAskSettings?.setup && (
              <Suspense fallback={null}>
                {/* Pause the sidebar promotion while keeping shortcut setup resumable. */}
                <PointAskOffer visible={false} />
              </Suspense>
            )}
            {changelog && !mini && !onboardingVisible ? (
              <Suspense fallback={null}>
                <ProductChangelogCard
                  me={changelog.me}
                  rpc={changelog.rpc}
                  onMeUpdated={(next) =>
                    changelog.onMeUpdated({
                      ...(changelog.me ?? next),
                      dismissedChangelogIds: [
                        ...new Set([
                          ...(changelog.me?.dismissedChangelogIds ?? []),
                          ...(next.dismissedChangelogIds ?? []),
                        ]),
                      ],
                    })
                  }
                  onOpenSettings={(section) => {
                    setMobileOpen(false);
                    openSettings(section);
                  }}
                  onOpenIntegrations={() => {
                    setMobileOpen(false);
                    openIntegrations();
                  }}
                  onOpenSkills={() => {
                    setMobileOpen(false);
                    openSkills();
                  }}
                  onOpenTemplates={() => {
                    setMobileOpen(false);
                    openTemplates();
                  }}
                  onCreateBot={() => {
                    setMobileOpen(false);
                    setCreateBotOpen(true);
                  }}
                  onOpenRoutines={() => {
                    setMobileOpen(false);
                    if (window.location.pathname.includes("/groups/") && bots[0]) {
                      navigate(`/app/${bots[0].id}`);
                    }
                    setPanel("routines");
                  }}
                />
              </Suspense>
            ) : null}
          </div>
          <ShellSidebarFooter
            mini={mini}
            logos={footerLogos}
            user={user}
            billingEnabled={billingEnabled}
            workspaceApps={workspaceApps}
            navLinks={navLinks}
            closeMobileSidebar={() => setMobileOpen(false)}
            navigate={navigate}
            openSettings={openSettings}
            openIntegrations={openIntegrations}
            openSkills={openSkills}
            openTemplates={openTemplates}
            openSpaceChat={openSpaceChat}
          />
        </Sidebar>
      </TooltipProvider>
    </>
  );
}

function ShellSidebarFooter({
  mini,
  logos,
  user,
  billingEnabled,
  workspaceApps,
  navLinks,
  closeMobileSidebar,
  navigate,
  openSettings,
  openIntegrations,
  openSkills,
  openTemplates,
  openSpaceChat,
}: {
  mini: boolean;
  logos: Array<{ name: string; logo?: string | null }>;
  user: User | undefined;
  billingEnabled?: boolean;
  workspaceApps: readonly WorkspaceAppDescriptor[];
  navLinks: NavLink[];
  closeMobileSidebar: () => void;
  navigate: (path: string) => void;
  openSettings: (section: SettingsSection) => void;
  openIntegrations: () => void;
  openSkills: () => void;
  openTemplates: () => void;
  openSpaceChat: (spaceId: string, path: string) => void;
}) {
  const { t } = useLingui();
  const userId = useQueryUserId();
  const { organizations, activeOrganizationId } = useOrganizations();
  const { status: billing } = useBilling();
  const usage = useUsageHint();
  const [menuOpen, setMenuOpen] = useState(false);
  const [accounts, setAccounts] = useState<SwitchableAccount[] | null>(null);
  const [droppedAccount, setDroppedAccount] = useState<SwitchableAccount | null>(null);
  const [servers, setServers] = useState<string[]>([]);
  const [quitAndStopBots, setQuitAndStopBots] = useState(false);
  useEffect(() => {
    if (!menuOpen) return;
    let current = true;
    void fetchSwitchableAccounts().then((found) => {
      if (current) setAccounts(found);
    });
    void desktopBridge()
      ?.server?.saved?.()
      .then((found) => {
        if (current) setServers(found);
      });
    void desktopBridge()
      ?.bots?.quitAndStopAvailable()
      .then((available) => {
        if (current) setQuitAndStopBots(available);
      });
    return () => {
      current = false;
    };
  }, [menuOpen]);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [creatingOrganization, setCreatingOrganization] = useState(false);
  const referral = billing?.referral;
  const [logOutError, setLogOutError] = useState<string | null>(null);
  const { signingOut, logOut } = useSignOut("/sign-in", (message) => {
    // A failed sign-out reloads the page: reopen the menu so its error shows.
    setMenuOpen(true);
    setLogOutError(message);
  });
  const { label: userName, initial: initials } = accountDisplay(user ?? {}, t`You`);
  return (
    <>
      <SidebarFooter
        mini={mini}
        logos={logos}
        name={userName}
        initials={initials}
        image={user?.image}
        email={user?.email}
        open={menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open);
          if (!open) setLogOutError(null);
        }}
        onIntegrations={() => {
          setMenuOpen(false);
          openIntegrations();
        }}
        onSkills={() => {
          setMenuOpen(false);
          openSkills();
        }}
        onTemplates={() => {
          setMenuOpen(false);
          openTemplates();
        }}
        workspaceApps={workspaceApps}
        onWorkspaceApp={(app) => {
          setMenuOpen(false);
          closeMobileSidebar();
          navigate(app.webPath);
        }}
        links={navLinks}
        onLink={(link) => {
          setMenuOpen(false);
          closeMobileSidebar();
          navigate(`/app/x/${link.id}`);
        }}
        onSharedPages={() => {
          setMenuOpen(false);
          closeMobileSidebar();
          navigate("/review");
        }}
        onArtifacts={() => {
          setMenuOpen(false);
          closeMobileSidebar();
          navigate("/app/artifacts");
        }}
        onSettings={() => {
          setMenuOpen(false);
          openSettings("general");
        }}
        usage={usage}
        onUsage={() => {
          setMenuOpen(false);
          openSettings("usage");
        }}
        onInvite={
          referral
            ? () => {
                setMenuOpen(false);
                setInviteOpen(true);
              }
            : undefined
        }
        onWhatsNew={() => {
          setMenuOpen(false);
          setWhatsNewOpen(true);
        }}
        onFeedback={
          billingEnabled !== undefined
            ? () => {
                setMenuOpen(false);
                setFeedbackOpen(true);
              }
            : undefined
        }
        onLogOut={() => {
          setLogOutError(null);
          void logOut();
        }}
        signingOut={signingOut}
        logOutError={logOutError}
        organizations={organizations}
        activeOrganizationId={activeOrganizationId}
        onSwitchOrganization={(organization) => {
          setMenuOpen(false);
          if (organization.id !== activeOrganizationId)
            void switchOrganization(userId, organization, openSpaceChat);
        }}
        onCreateOrganization={() => {
          setMenuOpen(false);
          setCreatingOrganization(true);
        }}
        accounts={accounts}
        onSwitchAccount={(account) => {
          setMenuOpen(false);
          if (userId) void switchAccount(account, userId);
        }}
        onAddAccount={
          userId
            ? () => {
                setMenuOpen(false);
                // A full browser signs out of the account used longest ago; say so first.
                const dropped =
                  accounts && accounts.length + 1 >= MAX_SIGNED_IN_ACCOUNTS
                    ? accounts.at(-1)
                    : null;
                if (dropped) setDroppedAccount(dropped);
                else void addAccount(userId);
              }
            : undefined
        }
        servers={servers}
        onOpenServerWindow={
          desktopBridge()?.server?.openWindow
            ? (serverUrl) => {
                setMenuOpen(false);
                void desktopBridge()?.server?.openWindow?.(serverUrl);
              }
            : undefined
        }
        onSwitchServer={(serverUrl) => {
          setMenuOpen(false);
          void desktopBridge()?.server?.switch?.(serverUrl);
        }}
        onQuitAndStopBots={
          quitAndStopBots
            ? () => {
                setMenuOpen(false);
                void desktopBridge()?.bots?.quitAndStop();
              }
            : undefined
        }
      />
      {droppedAccount && userId ? (
        <ConfirmDialog
          variant="default"
          title={t`Sign out of ${droppedAccount.email}?`}
          description={t`You can stay signed in to up to ${MAX_SIGNED_IN_ACCOUNTS} accounts. Adding another signs out of the one you used longest ago.`}
          confirmLabel={t`Add account`}
          onCancel={() => setDroppedAccount(null)}
          onConfirm={() => void addAccount(userId)}
        />
      ) : null}
      {creatingOrganization ? (
        <Suspense>
          <CreateOrganizationDialog
            onClose={() => setCreatingOrganization(false)}
            openSpaceChat={openSpaceChat}
          />
        </Suspense>
      ) : null}
      {referral && inviteOpen ? (
        <Suspense>
          <InviteDialog referral={referral} onClose={() => setInviteOpen(false)} />
        </Suspense>
      ) : null}
      {whatsNewOpen ? (
        <Suspense fallback={null}>
          <WhatsNewDialog onClose={() => setWhatsNewOpen(false)} />
        </Suspense>
      ) : null}
      {billingEnabled !== undefined && feedbackOpen ? (
        <Suspense fallback={null}>
          <FeedbackDialog
            billingEnabled={billingEnabled}
            open={feedbackOpen}
            onOpenChange={setFeedbackOpen}
          />
        </Suspense>
      ) : null}
    </>
  );
}
