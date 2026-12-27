import { useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { Button, Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web";
import { Bell, PanelLeft, PanelLeftClose, Plus, Search } from "lucide-react";
import type { ComponentProps } from "react";
import { Suspense } from "react";
import { ErrorBoundary, SectionLoadFailed } from "../../../components/ErrorBoundary";
import { IconTooltip } from "../../../components/IconTooltip";
import { WindowChrome } from "../../../components/WindowChrome";
import { desktopBridge, windowChromeKind } from "../../../lib/platform/desktop";
import { lazyComponent } from "../../../lib/platform/preload-recovery";
import { useMemberLimits } from "../../../lib/spaces/space-policy";
import { useAppRail } from "../app-rail";
import type { Panel } from "../right-panel-state";

const BotCreatePicker = lazyComponent(() =>
  import("../bots/bot-picker").then((module) => module.BotCreatePicker),
);

// A size class, since the Button sizes any svg without one to 16px.
const ICON = "size-4";
const TOGGLE_ICON = `${ICON} rtl:rotate-180`;
const STROKE = 1.75;

export function SidebarHeader({
  mini = false,
  createMenuOpen,
  setCreateMenuOpen,
  activityMode,
  toggleActivityMode,
  searchOpen = false,
  onSearch,
  setBotsSidebarCollapsedPref,
  bots,
  setMobileSidebarOpen,
  setPanel,
  navigate,
  openNewSection,
  setNewSpaceOpen,
  openAgentImport,
  setCreateBotOpen,
}: {
  mini?: boolean;
  createMenuOpen: boolean;
  setCreateMenuOpen: (open: boolean) => void;
  activityMode: boolean;
  toggleActivityMode: () => void;
  searchOpen?: boolean;
  onSearch?: () => void;
  setBotsSidebarCollapsedPref: (collapsed: boolean) => void;
  bots: Bot[];
  setMobileSidebarOpen: (open: boolean) => void;
  setPanel: (panel: Panel) => void;
  navigate: (path: string) => void;
  openNewSection: () => void;
  setNewSpaceOpen: (open: boolean) => void;
  openAgentImport: () => void;
  setCreateBotOpen: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const chromeKind = windowChromeKind(desktopBridge());
  const hasWindowChrome = chromeKind !== "none";
  // The rail holds the window controls from md up; the phone drawer still needs them.
  const rail = useAppRail();
  const toggleLabel = mini ? t`Show bots` : t`Minimize bots`;
  // In the icon rail the actions stack, so a label above or below covers its neighbour.
  const labelSide = mini ? "inline-end" : undefined;
  // In the rail the buttons share the bot tiles' box, so hover shapes line up. Elsewhere they
  // float like the chat header's.
  const railTile = mini ? "size-12 rounded-xl text-muted-foreground" : "";
  // Beside the macOS traffic lights the toggle keeps the spot it has in the open sidebar.
  const pinnedToggle = chromeKind === "darwin" && !rail;
  // Beside the rail, the first tile lines up with the rail's, below the window controls.
  const miniPadding = hasWindowChrome ? (rail ? "pt-10 pb-3" : "pt-5 pb-3") : "pt-0.5 pb-4.5";
  const toggle = (
    <IconTooltip label={toggleLabel} side={labelSide}>
      <Button
        variant={mini && !pinnedToggle ? "ghost" : "floating"}
        size="icon-lg"
        className={`app-no-drag hidden md:inline-flex ${mini && pinnedToggle ? "fixed start-23 top-2 z-20" : railTile}`}
        aria-label={toggleLabel}
        data-testid={mini ? "restore-bots-sidebar" : "minimize-bots-sidebar"}
        onClick={() => setBotsSidebarCollapsedPref(!mini)}
      >
        {mini ? (
          <PanelLeft className={TOGGLE_ICON} strokeWidth={STROKE} aria-hidden="true" />
        ) : (
          <PanelLeftClose className={TOGGLE_ICON} strokeWidth={STROKE} aria-hidden="true" />
        )}
      </Button>
    </IconTooltip>
  );
  return (
    <div
      className={`app-drag flex items-center ${mini ? `flex-col gap-1 px-0 ${miniPadding}` : "justify-between px-3 pt-2 pb-2.5"}`}
    >
      <div className={`flex items-center ${mini ? "flex-col gap-2" : "gap-2"}`}>
        {hasWindowChrome ? (
          mini ? (
            <WindowChrome className={rail ? "md:hidden" : undefined} />
          ) : (
            <WindowChrome besideRail={rail} />
          )
        ) : null}
        {toggle}
      </div>
      {/* Fits beside the macOS window controls at the narrowest sidebar width. */}
      <div className={`relative flex items-center gap-1 ${mini ? "flex-col" : ""}`}>
        {onSearch && !mini ? (
          <IconTooltip label={t`Search`} side={labelSide}>
            <Button
              variant="floating"
              size="icon-lg"
              aria-label={t`Search`}
              aria-pressed={searchOpen}
              data-testid="sidebar-search-trigger"
              onClick={onSearch}
              className="app-no-drag"
            >
              <Search className={ICON} strokeWidth={STROKE} aria-hidden="true" />
            </Button>
          </IconTooltip>
        ) : null}
        {mini ? null : (
          <IconTooltip label={t`Activity`} side={labelSide}>
            <Button
              variant="floating"
              size="icon-lg"
              aria-label={t`Activity`}
              aria-pressed={activityMode}
              data-activity-mode={activityMode ? "on" : "off"}
              onClick={toggleActivityMode}
              className={`app-no-drag ${activityMode ? "text-foreground" : ""}`}
            >
              {/* A filled bell marks Activity on, so on and hovered never look alike. */}
              <Bell
                className={ICON}
                strokeWidth={STROKE}
                fill={activityMode ? "currentColor" : "none"}
                aria-hidden="true"
              />
            </Button>
          </IconTooltip>
        )}
        <Popover open={createMenuOpen} onOpenChange={setCreateMenuOpen}>
          <IconTooltip label={t`Create`} side={labelSide}>
            <PopoverTrigger
              render={
                <Button
                  variant={mini ? "ghost" : "floating"}
                  size="icon-lg"
                  className={`app-no-drag ${railTile}`}
                />
              }
              aria-label={t`Create`}
              data-testid="create-menu-trigger"
            >
              <Plus className={ICON} strokeWidth={STROKE} aria-hidden="true" />
            </PopoverTrigger>
          </IconTooltip>
          {/* Unmount with the state change so the panel it opens never coexists with the menu. */}
          {createMenuOpen ? (
            <Suspense fallback={null}>
              <PopoverContent
                align="end"
                className="app-no-drag w-auto gap-0 overflow-hidden p-0 data-closed:animate-none"
              >
                <PolicyBotCreatePicker
                  bots={bots}
                  onCreateBot={() => {
                    setCreateMenuOpen(false);
                    setMobileSidebarOpen(false);
                    setCreateBotOpen(true);
                  }}
                  onImportAgent={() => {
                    setCreateMenuOpen(false);
                    setMobileSidebarOpen(false);
                    openAgentImport();
                  }}
                  onOpenBot={(id) => {
                    setCreateMenuOpen(false);
                    setMobileSidebarOpen(false);
                    navigate(`/app/${id}`);
                  }}
                  onCreateGroup={() => {
                    setCreateMenuOpen(false);
                    setMobileSidebarOpen(false);
                    setPanel("create-group");
                  }}
                  onCreateSection={() => {
                    setCreateMenuOpen(false);
                    setMobileSidebarOpen(false);
                    openNewSection();
                  }}
                  onCreateSpace={() => {
                    setCreateMenuOpen(false);
                    setMobileSidebarOpen(false);
                    setNewSpaceOpen(true);
                  }}
                />
              </PopoverContent>
            </Suspense>
          ) : null}
        </Popover>
      </div>
    </div>
  );
}

/** Mounted with the menu, so the Space's policy is read only once it opens. */
function PolicyBotCreatePicker(
  props: Omit<ComponentProps<typeof BotCreatePicker>, "createLocked">,
) {
  return (
    <ErrorBoundary fallback={<SectionLoadFailed />}>
      <BotCreatePicker {...props} createLocked={useMemberLimits().botsLocked} />
    </ErrorBoundary>
  );
}
