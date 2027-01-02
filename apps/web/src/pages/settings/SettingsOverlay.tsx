import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { Bot, BotAvatarSet, LabFeature } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  ListSearchInput,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { PlanUsage } from "../../components/billing/PlanUsage";
import {
  CloudComputerSizes,
  useCloudComputers,
} from "../../components/computers/CloudComputerSizes";
import {
  ComputerDeviceSettings,
  userDevicesQuery,
  useThisComputer,
} from "../../components/computers/ComputerDeviceSettings";
import { computersAreUnavailable } from "../../components/computers/ComputersUnavailableHint";
import { PhonePairingSettings } from "../../components/computers/PhonePairingSettings";
import { DesktopUpdateSection } from "../../components/DesktopUpdates";
import { ApprovalRulesSettings } from "../../components/settings/ApprovalRulesSettings";
import { SETTINGS_CONTENT_WIDTH } from "../../components/settings/SettingsRows";
import { VaultSettings } from "../../components/vault/VaultSettings";
import { canChooseOwnComputer } from "../../lib/computers/computer-sandbox";
import { desktopBridge } from "../../lib/platform/desktop";
import { useQueryUserId } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
import { selectedSpaceId } from "../../lib/query/rpc";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { useEventListener } from "../../lib/use-event-listener";
import { ModelSettingsOverlay } from "../model-settings/ModelSettingsOverlay";
import type { SettingsSpace } from "../shell/create-delete-dialogs";
import type { SettingsSection } from "../shell/shell-overlay-url";
import { ComputerSettingsPanel, GeneralSettingsPanels } from "./AccountSettingsOverlay";
import { BillingSettingsPanel } from "./BillingSettingsPanel";
import { LabsSettingsPanel } from "./LabsSettingsPanel";
import { MemorySettingsOverlay } from "./MemorySettingsOverlay";
import { MessagingSettingsPanel } from "./MessagingSettingsPanel";
import type { OrganizationPage } from "./OrganizationSettingsPanel";
import { OrganizationOptionsMenu, OrganizationSettingsPanel } from "./OrganizationSettingsPanel";
import { PaymentWalletSettingsPanel } from "./PaymentWalletSettingsPanel";
import { PointAskSettings } from "./PointAskSettings";
import { SpaceSettingsPanel } from "./SpaceSettingsPanel";
import { SpacesSettingsPanel } from "./SpacesSettingsPanel";
import { useSettingsNavItems } from "./settings-nav";
import { useSettingsSearch } from "./settings-search";
import { UsageSettingsPanel } from "./UsageSettingsPanel";
import { VoiceSettingsOverlay } from "./VoiceSettingsOverlay";

export function SettingsOverlay({
  space,
  spaces = [],
  onOpenSpace,
  onNewSpace,
  onRenameSpace,
  onDeleteSpace,
  onPauseSpace,
  onResumeSpace,
  email,
  name,
  section: requestedSection,
  initialModelProvider,
  onClearInitialModelProvider,
  onSectionChange,
  onNameSaved,
  timezone,
  onTimezoneChange,
  botAvatarSet,
  onBotAvatarSetChange,
  onAccountImported,
  onImportAgent,
  onOpenBot,
  labs,
  labsAvailable,
  onLabToggle,
  billingEnabled = false,
  showServerAdmin = false,
  sandboxProvider,
  onSandboxProviderChange,
  computerSettingsEnabled = false,
  messagingEnabled = false,
  paymentWalletProvider = null,
  onClose,
  onVoiceStatusMaybeChanged,
  onLeftSpace,
  shellRpc,
}: {
  /** The space the Space page edits; it need not be the selected space. */
  space?: SettingsSpace | null;
  spaces?: { id: string; name: string }[];
  onOpenSpace?: (spaceId: string) => void;
  onNewSpace?: () => void;
  onRenameSpace?: (spaceId: string, name: string, client: RpcClient) => Promise<void>;
  onDeleteSpace?: (spaceId: string) => Promise<void>;
  /** Stops or restarts a Space this member owns; the panel offers them only then. */
  onPauseSpace?: (client: RpcClient) => Promise<void>;
  onResumeSpace?: (client: RpcClient) => Promise<void>;
  email?: string | null;
  name: string;
  section: SettingsSection;
  /** Opens Models directly on this provider's connection setup form. */
  initialModelProvider?: string | null;
  onClearInitialModelProvider?: () => void;
  onSectionChange: (section: SettingsSection) => void;
  onNameSaved?: () => Promise<void>;
  timezone: string | null;
  onTimezoneChange: (timezone: string, client: RpcClient) => Promise<void>;
  botAvatarSet?: BotAvatarSet;
  onBotAvatarSetChange?: (set: BotAvatarSet) => Promise<void>;
  onAccountImported?: () => Promise<void>;
  onImportAgent?: () => void;
  onOpenBot?: (bot: Bot) => void;
  labs: readonly LabFeature[];
  /** The Labs features this account can switch; Labs is hidden when there are none. */
  labsAvailable: readonly LabFeature[];
  onLabToggle: (feature: LabFeature, enabled: boolean, client: RpcClient) => Promise<void>;
  billingEnabled?: boolean;
  showServerAdmin?: boolean;
  sandboxProvider?: string | null;
  onSandboxProviderChange?: (sandboxProvider: string) => void;
  /** Admins choose where new computers run. */
  computerSettingsEnabled?: boolean;
  messagingEnabled?: boolean;
  /** The wallet this deployment lets bots spend from; none hides Wallet. */
  paymentWalletProvider?: { id: string; name: string } | null;
  onClose: () => void;
  onVoiceStatusMaybeChanged?: () => void | Promise<void>;
  /** After leaving a space, with the space the server moved this person to. */
  onLeftSpace?: (spaceId: string, activeSpaceId: string) => void;
  /** Pinned to the space this window shows; billing acts on it. */
  shellRpc: RpcClient;
}) {
  const { t, i18n } = useLingui();
  const panelRef = useRef<HTMLDivElement>(null);
  // State, not a ref: the overflow watcher must follow the nav when it remounts.
  const [nav, setNav] = useState<HTMLElement | null>(null);
  const [navOverflow, setNavOverflow] = useState({ previous: false, next: false });
  const usageRef = useRef<HTMLDivElement>(null);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [organizationPage, setOrganizationPage] = useState<OrganizationPage>("main");
  // A new object holds the hint for another four seconds; null lets it go.
  const [recoveryHold, setRecoveryHold] = useState<object | null>(null);
  const keepComputerRecovery = recoveryHold !== null;
  const showComputerSetup =
    computerSettingsEnabled &&
    (canChooseOwnComputer(sandboxProvider) ||
      keepComputerRecovery ||
      computersAreUnavailable(sandboxProvider));
  const cloud = useCloudComputers();
  const devices = useQuery(userDevicesQuery(useQueryUserId()));
  const { thisComputer, plainHttp } = useThisComputer();
  // With computer settings on, the tab always shows, so someone with none can see how to add one.
  const showComputer =
    computerSettingsEnabled ||
    showComputerSetup ||
    Boolean(cloud.data) ||
    cloud.isError ||
    (devices.data?.devices.length ?? 0) > 0 ||
    (devices.data?.phones.length ?? 0) > 0 ||
    devices.isError ||
    thisComputer !== null ||
    plainHttp;
  const showUpdates = Boolean(desktopBridge()?.update);
  const { navItems, hasPhoneAccess } = useSettingsNavItems({
    messaging: messagingEnabled,
    wallet: Boolean(paymentWalletProvider),
    computer: showComputer,
    billing: billingEnabled,
    updates: showUpdates,
    labs: labsAvailable.length > 0,
  });

  const computerTab = navItems.find((item) => item.id === "computer");
  // A section that isn't available yet (billing before its flag loads) shows General until it is.
  const section =
    (requestedSection === "live" && !desktopBridge()?.pointAskSettings) ||
    (requestedSection === "computer" && !computerTab) ||
    (requestedSection === "billing" && !billingEnabled) ||
    (requestedSection === "messaging" && !messagingEnabled) ||
    (requestedSection === "wallet" && !paymentWalletProvider) ||
    (requestedSection === "updates" && !showUpdates) ||
    (requestedSection === "labs" && labsAvailable.length === 0)
      ? "general"
      : requestedSection;
  const search = useSettingsSearch(
    navItems,
    labsAvailable,
    Boolean(thisComputer),
    section,
    showServerAdmin,
  );
  const panelBusy = memoryBusy || voiceBusy;
  // Settings are the account's, so they name no Space and the server reads the default one. Only
  // a Space's own page names its Space; billing and the organization follow the one open.
  const spaceId =
    section === "space"
      ? (space?.id ?? null)
      : section === "billing" || section === "organization"
        ? undefined
        : null;
  const releaseComputerRecovery = useCallback(() => setRecoveryHold(null), []);
  const holdComputerRecovery = useCallback(() => setRecoveryHold({}), []);
  useTimeout(releaseComputerRecovery, recoveryHold ? 4000 : null, recoveryHold);

  useEffect(() => {
    if (section !== "computer") releaseComputerRecovery();
  }, [section, releaseComputerRecovery]);

  useEffect(() => {
    if (section !== "organization") setOrganizationPage("main");
  }, [section]);

  useEffect(() => {
    if (section === "usage") usageRef.current?.focus();
  }, [section]);

  const measureNav = () => {
    if (!nav) return;
    const offset = Math.abs(nav.scrollLeft);
    setNavOverflow({
      previous: offset > 1,
      next: nav.scrollWidth - nav.clientWidth - offset > 1,
    });
  };
  useEventListener(nav, "scroll", measureNav);
  useEffect(() => {
    if (!nav) return;
    const revealSection = () => {
      if (nav.scrollWidth > nav.clientWidth) {
        nav.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({
          block: "nearest",
          inline: "nearest",
        });
      }
      measureNav();
    };
    revealSection();
    const observer =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(revealSection);
    observer?.observe(nav);
    return () => observer?.disconnect();
  }, [
    nav,
    section,
    computerTab?.label,
    search.query,
    billingEnabled,
    messagingEnabled,
    paymentWalletProvider,
    showUpdates,
    i18n.locale,
  ]);

  function scrollSections(direction: number) {
    if (!nav) return;
    const rtl = getComputedStyle(nav).direction === "rtl";
    nav.scrollBy({ left: nav.clientWidth * 0.75 * direction * (rtl ? -1 : 1), behavior: "smooth" });
  }

  const sectionTitle =
    section === "space"
      ? (space?.name ?? t`Space`)
      : (navItems.find((item) => item.id === section)?.label ??
        (section === "general" ? t`General` : t`Settings`));

  const sectionDescription =
    section === "space" ? undefined : navItems.find((item) => item.id === section)?.description;

  const closeLabel =
    section === "models"
      ? t`Close model settings`
      : section === "memory"
        ? t`Close memory settings`
        : section === "voice"
          ? t`Close voice settings`
          : t`Close user settings`;

  async function refreshVoiceStatus() {
    await onVoiceStatusMaybeChanged?.();
  }

  // Leaving is immediate, so the URL updates in the same tick; voice readiness refreshes behind it.
  function leaveSettings(next: () => void) {
    if (panelBusy) return;
    void refreshVoiceStatus();
    next();
  }

  function requestClose() {
    leaveSettings(onClose);
  }

  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (panelBusy) {
          details.cancel();
          return;
        }
        requestClose();
      }}
    >
      <DialogContent
        ref={panelRef}
        onKeyDown={(event) => {
          if (
            event.key === "/" &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !(event.target as HTMLElement).closest("input,textarea,select,[contenteditable=true]")
          ) {
            event.preventDefault();
            search.searchInput.current?.focus();
          }
          if (event.target !== search.searchInput.current) return;
          if (event.key === "Escape" && search.query) {
            event.stopPropagation();
            event.preventDefault();
            search.setQuery("");
          }
          if (
            !event.nativeEvent.isComposing &&
            search.active &&
            (event.key === "Enter" || event.key === "ArrowDown")
          ) {
            event.preventDefault();
            const first = nav?.querySelector<HTMLButtonElement>("button");
            if (event.key === "Enter") first?.click();
            else first?.focus();
          }
        }}
        data-testid="user-settings"
        data-settings-section={section}
        showCloseButton={false}
        initialFocus={() =>
          section === "usage" ? (usageRef.current ?? panelRef.current) : panelRef.current
        }
        className="flex h-[min(760px,calc(100%-2rem))] max-h-[calc(100%-2rem)] w-[min(936px,calc(100%-2rem))] flex-col gap-0 overflow-hidden rounded-2xl p-0 pointer-fine:max-h-[calc(100%-5rem)] sm:max-w-[936px]"
      >
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <div className="flex min-h-0 shrink-0 flex-col border-b border-border px-3 md:w-[216px] md:border-e md:border-b-0 md:bg-sidebar">
            <div className="pt-3">
              <ListSearchInput
                type="search"
                inputRef={search.searchInput}
                query={search.query}
                setQuery={search.setQuery}
                label={t`Search settings`}
                placeholder={t`Search settings`}
              />
            </div>
            <div className="flex min-h-0 items-center gap-1 md:contents">
              {/* Reserve arrow space so showing controls does not change the overflow measurement. */}
              <Button
                variant="ghost"
                size="icon-sm"
                className={`shrink-0 md:hidden ${navOverflow.previous || navOverflow.next ? "" : "invisible"}`}
                aria-label={t`Previous settings sections`}
                disabled={!navOverflow.previous || panelBusy}
                onClick={() => scrollSections(-1)}
              >
                <ChevronLeft className="rtl:rotate-180" />
              </Button>
              <nav
                ref={setNav}
                data-testid="settings-nav"
                aria-label={t`Settings`}
                className="flex min-w-0 flex-1 flex-row gap-1 overflow-x-auto py-3 md:flex-col md:overflow-y-auto"
              >
                {search.active && !search.visible.length ? (
                  <span
                    role="status"
                    className="px-2 py-2 text-body-sm text-muted-foreground"
                  >{t`No settings found`}</span>
                ) : null}
                {search.visible.map(({ item, label }) => {
                  const Icon = item.icon;
                  // A space's page is reached from Spaces, so Spaces stays marked.
                  const active =
                    !search.active && item.id === (section === "space" ? "spaces" : section);
                  return (
                    <button
                      key={JSON.stringify([item.id, label])}
                      type="button"
                      data-testid={label ? undefined : `settings-nav-${item.id}`}
                      aria-current={active ? "page" : undefined}
                      disabled={panelBusy}
                      onClick={() => {
                        if (item.id === "organization") setOrganizationPage("main");
                        search.select(item.id, label);
                        onSectionChange(item.id);
                      }}
                      className={`flex shrink-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-start text-body transition-colors disabled:pointer-events-none disabled:opacity-50 ${
                        active
                          ? "bg-accent text-accent-foreground"
                          : "text-muted-foreground hover:bg-accent hover:text-foreground"
                      }`}
                    >
                      <Icon className="size-4 shrink-0" strokeWidth={1.75} />
                      <span className="min-w-0 whitespace-nowrap md:whitespace-normal">
                        {label ?? item.label}
                        {label ? (
                          <span className="block text-caption text-muted-foreground">
                            {item.label}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </nav>
              <Button
                variant="ghost"
                size="icon-sm"
                className={`shrink-0 md:hidden ${navOverflow.previous || navOverflow.next ? "" : "invisible"}`}
                aria-label={t`Next settings sections`}
                disabled={!navOverflow.next || panelBusy}
                onClick={() => scrollSections(1)}
              >
                <ChevronRight className="rtl:rotate-180" />
              </Button>
            </div>
          </div>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div
              data-testid="settings-header"
              className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-6 pb-5 pt-6 sm:px-8 sm:pt-7"
            >
              <div className="flex min-w-0 items-center gap-2">
                {section === "space" ? (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="-ms-2 shrink-0"
                    aria-label={t`Back`}
                    disabled={panelBusy}
                    onClick={() => onSectionChange("spaces")}
                  >
                    <ChevronLeft className="rtl:rotate-180" />
                  </Button>
                ) : null}
                <div className="min-w-0">
                  <DialogTitle className="break-words text-heading2 font-medium text-foreground">
                    {sectionTitle}
                  </DialogTitle>
                  {sectionDescription ? (
                    <DialogDescription className="mt-1 text-body text-muted-foreground">
                      {sectionDescription}
                    </DialogDescription>
                  ) : null}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {section === "organization" && organizationPage === "main" ? (
                  <OrganizationOptionsMenu onActivityLog={() => setOrganizationPage("log")} />
                ) : null}
                <DialogClose
                  aria-label={closeLabel}
                  disabled={panelBusy}
                  render={<Button variant="ghost" size="icon-sm" />}
                >
                  <XIcon />
                </DialogClose>
              </div>
            </div>

            <SpaceRpcProvider spaceId={spaceId}>
              <div
                key={spaceId ?? "selected"}
                ref={search.scrollRef}
                data-testid="settings-scroll"
                className={`min-h-0 flex-1 ${
                  section === "memory"
                    ? "flex flex-col overflow-hidden"
                    : "rk-scroll overflow-y-auto overscroll-contain px-6 pb-6 pt-6 sm:px-8 sm:pb-8"
                }`}
              >
                {/* Memory scrolls its own body and applies the same width there; Usage's table needs the room. */}
                <div
                  className={
                    section === "memory" || section === "usage"
                      ? "contents"
                      : SETTINGS_CONTENT_WIDTH
                  }
                >
                  {section === "live" ? (
                    <PointAskSettings onSectionChange={onSectionChange} />
                  ) : null}
                  {section === "general" ? (
                    <GeneralSettingsPanels
                      email={email}
                      name={name}
                      onNameSaved={onNameSaved}
                      timezone={timezone}
                      onTimezoneChange={onTimezoneChange}
                      botAvatarSet={botAvatarSet}
                      onBotAvatarSetChange={onBotAvatarSetChange}
                      onAccountImported={onAccountImported}
                      onImportAgent={onImportAgent}
                      onOpenBot={onOpenBot}
                    />
                  ) : null}
                  {section === "spaces" ? (
                    <SpacesSettingsPanel
                      spaces={spaces}
                      onOpenSpace={(spaceId) => onOpenSpace?.(spaceId)}
                      onNewSpace={onNewSpace && (() => leaveSettings(onNewSpace))}
                    />
                  ) : null}
                  {section === "space" && space ? (
                    <SpaceSettingsPanel
                      key={space.id}
                      space={space}
                      lone={spaces.length <= 1}
                      onRename={(name, client) =>
                        onRenameSpace?.(space.id, name, client) ?? Promise.resolve()
                      }
                      onDelete={() => onDeleteSpace?.(space.id) ?? Promise.resolve()}
                      onLeft={(activeSpaceId) => onLeftSpace?.(space.id, activeSpaceId)}
                      onClose={requestClose}
                      onPauseSpace={onPauseSpace}
                      onResumeSpace={onResumeSpace}
                      onBusyChange={setVoiceBusy}
                      // Billing acts on the Space the app shows, so only its plan is offered.
                      onUpgrade={
                        billingEnabled && space.id === selectedSpaceId()
                          ? () => onSectionChange("billing")
                          : undefined
                      }
                    />
                  ) : null}
                  {section === "organization" ? (
                    <OrganizationSettingsPanel
                      page={organizationPage}
                      onPageChange={setOrganizationPage}
                      onBusyChange={setVoiceBusy}
                    />
                  ) : null}
                  {section === "confirmations" ? <ApprovalRulesSettings scope="account" /> : null}
                  {section === "vault" ? <VaultSettings scope="account" /> : null}
                  {section === "messaging" && messagingEnabled ? (
                    <MessagingSettingsPanel
                      onAdminSetup={showServerAdmin ? () => onSectionChange("general") : undefined}
                    />
                  ) : null}
                  {section === "wallet" && paymentWalletProvider ? (
                    <PaymentWalletSettingsPanel provider={paymentWalletProvider} />
                  ) : null}
                  {section === "usage" ? (
                    <>
                      <PlanUsage />
                      <UsageSettingsPanel panelRef={usageRef} />
                    </>
                  ) : null}
                  {section === "computer" ? (
                    <div className="space-y-8">
                      {hasPhoneAccess ? <PhonePairingSettings /> : null}
                      <ComputerSettingsPanel
                        setup={showComputerSetup}
                        sandboxProvider={sandboxProvider}
                        onSandboxProviderChange={(next) => {
                          onSandboxProviderChange?.(next);
                          holdComputerRecovery();
                        }}
                        onRecoveryDismissed={releaseComputerRecovery}
                        computerSettingsEnabled={computerSettingsEnabled}
                      >
                        <CloudComputerSizes
                          onUpgrade={billingEnabled ? () => onSectionChange("billing") : undefined}
                        />
                      </ComputerSettingsPanel>
                      <ComputerDeviceSettings />
                    </div>
                  ) : null}
                  {section === "labs" ? (
                    <LabsSettingsPanel
                      labs={labs}
                      available={labsAvailable}
                      onLabToggle={onLabToggle}
                    />
                  ) : null}
                  {section === "billing" && billingEnabled ? (
                    <BillingSettingsPanel client={shellRpc} />
                  ) : null}
                  {section === "updates" && showUpdates ? <DesktopUpdateSection /> : null}
                  {section === "models" ? (
                    <ModelSettingsOverlay
                      embedded
                      scope="account"
                      initialProvider={initialModelProvider}
                      onClearInitialProvider={onClearInitialModelProvider}
                      onClose={requestClose}
                    />
                  ) : null}
                  {section === "memory" ? (
                    <MemorySettingsOverlay onBusyChange={setMemoryBusy} />
                  ) : null}
                  {section === "voice" ? (
                    <VoiceSettingsOverlay
                      embedded
                      scope="account"
                      onClose={requestClose}
                      onBusyChange={setVoiceBusy}
                    />
                  ) : null}
                </div>
              </div>
            </SpaceRpcProvider>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
