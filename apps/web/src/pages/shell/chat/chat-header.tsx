import { useLingui } from "@lingui/react/macro";
import type { Bot, Group, ThreadSnapshot } from "@rakazo/contracts";
import { MEETING_CALENDAR_RETURN_PARAM } from "@rakazo/contracts";
import { meetingDestination, shownBotThreadId } from "@rakazo/core";
import { BotAvatar, Button, GroupAvatar } from "@rakazo/ui-web";
import { ArrowLeft, Gift, Menu, Video } from "lucide-react";
import { Suspense, useEffect, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useBilling } from "../../../components/billing/SubscriptionGate";
import { lazyOverlay } from "../../../components/ErrorBoundary";
import { IconTooltip } from "../../../components/IconTooltip";
import { WindowChrome } from "../../../components/WindowChrome";
import { desktopBridge, windowChromeKind } from "../../../lib/platform/desktop";
import { usePreloadRecoveryState } from "../../../lib/platform/preload-recovery";
import { AvatarDownloadMenu } from "../bots/avatar-download-menu";
import { InviteDialog } from "../organization-dialogs";
import { ChatCartButton } from "./chat-cart";
import { MessagePinsMenu } from "./message-pins";

const MeetingsDialog = lazyOverlay(() =>
  import("../meetings/meetings-dialog").then((module) => module.default),
);

/** The floating header over the transcript: navigation, the chat's name, meetings and invite. */
export function ChatHeader({
  inGroup,
  active,
  activeGroup,
  activeSnapshot,
  panelOpen,
  onBack,
  onOpenNavigation,
  onTogglePanel,
}: {
  inGroup: boolean;
  active: Bot | undefined;
  activeGroup: Group | undefined;
  activeSnapshot: ThreadSnapshot | null;
  panelOpen: boolean;
  onBack?: () => void;
  onOpenNavigation: () => void;
  onTogglePanel: () => void;
}) {
  const { t } = useLingui();
  const referral = useBilling().status?.referral;
  const [inviteOpen, setInviteOpen] = useState(false);
  const macChrome = windowChromeKind(desktopBridge()) === "darwin";
  return (
    <div
      data-testid="chat-header"
      className="pointer-events-none absolute inset-x-0 top-0 z-10 grid grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-2 px-3 pt-2 pb-3 md:px-[22px] [&_button]:pointer-events-auto"
    >
      <div className="flex items-center gap-2">
        {macChrome ? <WindowChrome className="md:hidden" /> : null}
        <Button
          variant="floating"
          size="icon-lg"
          data-navigation-trigger=""
          aria-label={onBack ? t`Back` : t`Open navigation`}
          onClick={onBack ?? onOpenNavigation}
          className={onBack ? "app-no-drag" : "app-no-drag md:hidden"}
        >
          {onBack ? (
            <ArrowLeft className="size-4" />
          ) : (
            <Menu strokeWidth={1.75} className="size-4" />
          )}
        </Button>
      </div>
      {/* With no bot or group the chip has nothing to open, so it is left out. */}
      {inGroup || active ? (
        <Button
          variant="floating"
          size="lg"
          data-testid="bot-settings-trigger"
          aria-expanded={panelOpen}
          onClick={onTogglePanel}
          className="app-no-drag min-w-0 gap-2 ps-1.5 pe-3.5"
        >
          {inGroup ? (
            <GroupAvatar
              members={activeSnapshot?.members ?? activeGroup?.members ?? []}
              size={26}
            />
          ) : active ? (
            <AvatarDownloadMenu name={active.name}>
              <BotAvatar
                isPrimary={active.isPrimary}
                avatarSet={active.avatarSet}
                color={active.color}
                identity={active.id}
                size={26}
                status={active.status}
              />
            </AvatarDownloadMenu>
          ) : null}
          <span className="min-w-0">
            <span className="block truncate text-body-lg font-medium text-foreground" dir="auto">
              {inGroup
                ? (activeGroup?.name ?? activeSnapshot?.groupName ?? t`Group`)
                : active?.name}
            </span>
          </span>
          {onBack ? (
            <span className="shrink-0 text-label text-muted-foreground">{t`Thread`}</span>
          ) : null}
        </Button>
      ) : (
        <div />
      )}
      <div className="flex items-center justify-self-end gap-2">
        <MessagePinsMenu />
        <ChatCartButton />
        {!inGroup && active ? (
          <MeetingsControl
            key={active.id}
            bot={meetingDestination(
              active,
              shownBotThreadId(active.id, activeSnapshot, active.threadId),
            )}
          />
        ) : null}
        {referral && !inGroup && active ? (
          <IconTooltip label={t`Invite a friend`}>
            <Button
              variant="floating"
              size="icon-lg"
              aria-label={t`Invite a friend`}
              onClick={() => setInviteOpen(true)}
              className="app-no-drag"
            >
              <Gift strokeWidth={1.75} className="size-4" />
            </Button>
          </IconTooltip>
        ) : null}
      </div>
      {referral && inviteOpen ? (
        <Suspense>
          <InviteDialog referral={referral} onClose={() => setInviteOpen(false)} />
        </Suspense>
      ) : null}
    </div>
  );
}

function MeetingsControl({ bot }: { bot: ReturnType<typeof meetingDestination> }) {
  const botId = bot.id;
  const { t } = useLingui();
  const { botId: routeBotId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const returningToCalendar =
    routeBotId === botId && searchParams.get(MEETING_CALENDAR_RETURN_PARAM) === "1";
  const [view, setView] = usePreloadRecoveryState<"closed" | "meetings" | "calendar">(
    `meetings:${botId}`,
    returningToCalendar ? "calendar" : "closed",
  );
  useEffect(() => {
    if (!returningToCalendar) return;
    setView("calendar");
    const next = new URLSearchParams(searchParams);
    next.delete(MEETING_CALENDAR_RETURN_PARAM);
    setSearchParams(next, { replace: true });
  }, [returningToCalendar, searchParams, setSearchParams, setView]);
  return (
    <>
      <IconTooltip label={t`Meetings`}>
        <Button
          variant="floating"
          size="icon-lg"
          aria-label={t`Meetings`}
          onClick={() => setView("meetings")}
          className="app-no-drag"
        >
          <Video strokeWidth={1.75} className="size-4" />
        </Button>
      </IconTooltip>
      {view !== "closed" ? (
        <Suspense>
          <MeetingsDialog
            bot={bot}
            showCalendar={view === "calendar"}
            onToggleCalendar={() => setView(view === "calendar" ? "meetings" : "calendar")}
            onClose={() => setView("closed")}
          />
        </Suspense>
      ) : null}
    </>
  );
}
