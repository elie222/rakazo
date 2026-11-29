import { useLingui } from "@lingui/react/macro";
import type { RunActivityRow } from "@rakazo/contracts";
import { activitySections } from "@rakazo/core";
import { activityPreview, runStatusLabel } from "@rakazo/i18n/activity";
import type { Href } from "expo-router";
import type { ReactElement, ReactNode } from "react";
import { useMemo } from "react";
import { Text, View } from "react-native";
import type { MobileBot, MobileGroup } from "../../lib/api/mobile-types";
import { formatActivityRelativeTime } from "../../lib/inbox/activity";
import type { InboxRowAction } from "../../lib/inbox/inbox-swipe";
import { inboxRowActionList } from "../../lib/inbox/inbox-swipe";
import { useOpenDecisions } from "../../lib/inbox/open-decisions";
import type { SpaceActivityStatus } from "../../lib/inbox/use-space-activity";
import { useThemedStyles } from "../../lib/native/native";
import { BotAvatar } from "../bots/bot-avatar";
import { GroupAvatar } from "../bots/group-avatar";
import type { RowMenuProps } from "./inbox-rows";
import { ChatSwipe, ConversationRow, FALLBACK_COLOR, SectionToggle } from "./inbox-rows";
import { createInboxStyles } from "./inbox-styles";

type SwipeTarget = { kind: "bot"; chat: MobileBot } | { kind: "group"; chat: MobileGroup };
type RowActions = { actions: InboxRowAction[]; onAction: (action: InboxRowAction) => void };

export type ActivitySwipe = RowMenuProps & {
  botAction: (action: InboxRowAction, bot: MobileBot) => void;
  groupAction: (action: InboxRowAction, group: MobileGroup) => void;
};

export function ActivitySection({
  activity,
  status,
  bots,
  groups,
  toggledSections,
  onToggleSection,
  openChat,
  swipe,
}: {
  activity: { active: RunActivityRow[]; recent: RunActivityRow[] };
  status: SpaceActivityStatus;
  bots: MobileBot[];
  groups: MobileGroup[];
  /** Section keys flipped from their default fold, stored with the inbox's collapsed sections. */
  toggledSections: ReadonlySet<string>;
  onToggleSection: (key: string) => void;
  openChat: (href: Href) => void;
  swipe?: ActivitySwipe;
}) {
  const styles = useThemedStyles(createInboxStyles);
  const { t } = useLingui();
  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots]);
  const groupsById = useMemo(() => new Map(groups.map((group) => [group.id, group])), [groups]);
  // Only chats in the inbox, so a chat archived from here leaves at once, like its inbox row.
  const inInbox = (run: RunActivityRow) =>
    run.groupId ? groupsById.has(run.groupId) : botsById.has(run.botId);
  // A waiting run counts only while its question is still open: runs can be left waiting after
  // the chat moved on. One read and found with nothing open is left out before the runs are
  // grouped, so a chat's newer work takes its place; one not read yet, or unreadable, stays.
  // Failed and stuck work keeps its place here.
  const active = activity.active.filter(inInbox);
  const check = useOpenDecisions(active);
  const questions = new Map(check.decisions.map((decision) => [decision.run.runId, decision.text]));
  const sections = activitySections({
    active: active.flatMap((run) => {
      // A running tool's open question needs the person, like a bot's own ask.
      if (run.status === "running" && questions.has(run.runId)) {
        return [{ ...run, status: "waiting_input" as const }];
      }
      const stale =
        run.status === "waiting_input" && !questions.has(run.runId) && check.settled.has(run.runId);
      return stale ? [] : [run];
    }),
    recent: activity.recent.filter(inInbox),
    bots,
    groups,
  });
  const attention = sections.attention;
  // The inbox's swipe actions and menu.
  const swipeable = (target: SwipeTarget, row: (actions?: RowActions) => ReactElement) => {
    if (!swipe) return row();
    const onAction = (action: InboxRowAction) =>
      target.kind === "bot"
        ? swipe.botAction(action, target.chat)
        : swipe.groupAction(action, target.chat);
    return (
      <ChatSwipe
        key={`${target.kind}:${target.chat.id}`}
        target={target}
        rowKey={`activity:${target.kind}:${target.chat.id}`}
        onAction={onAction}
        sections={swipe.sections}
        onOrganize={swipe.onOrganize}
        onEditSection={swipe.onEditSection}
        onSnooze={swipe.onSnooze && ((until) => swipe.onSnooze?.(target.kind, target.chat, until))}
      >
        {row({ actions: inboxRowActionList(target.chat), onAction })}
      </ChatSwipe>
    );
  };
  const runTarget = (run: RunActivityRow): SwipeTarget => {
    const group = run.groupId ? groupsById.get(run.groupId) : undefined;
    return group
      ? { kind: "group", chat: group }
      : { kind: "bot", chat: botsById.get(run.botId) as MobileBot };
  };
  const openRun = (run: RunActivityRow) => {
    if (run.groupId) {
      openChat({
        pathname: "/group-thread",
        params: { groupId: run.groupId, name: run.groupName ?? t`Group` },
      });
      return;
    }
    openChat({ pathname: "/thread", params: { botId: run.botId, name: run.botName } });
  };
  const runRows = (runs: RunActivityRow[], detailed = false) =>
    runs.map((run) =>
      swipeable(runTarget(run), (actions) => (
        <ActivityRow
          key={run.runId}
          run={run}
          bot={botsById.get(run.botId)}
          question={questions.get(run.runId)}
          detailed={detailed}
          onPress={() => openRun(run)}
          {...actions}
        />
      )),
    );
  const fold = (key: string, title: string, count: number, defaultOpen: boolean) => ({
    title,
    count,
    open: defaultOpen !== toggledSections.has(`activity:${key}`),
    onToggle: () => onToggleSection(`activity:${key}`),
  });
  const unreadCount = sections.unreadGroups.length + sections.unreadBots.length;

  if (attention.length + sections.working.length + unreadCount + sections.recent.length === 0) {
    if (status === "loading") return null;
    return (
      <Text style={styles.empty}>
        {status === "failed" ? t`Could not load activity` : t`No runs yet`}
      </Text>
    );
  }
  return (
    <View style={styles.activitySection}>
      {attention.length > 0 ? (
        <Fold {...fold("attention", t`Needs attention`, attention.length, true)}>
          {runRows(attention)}
        </Fold>
      ) : null}
      {sections.working.length > 0 ? (
        <Fold {...fold("working", t`Working`, sections.working.length, false)}>
          {runRows(sections.working)}
        </Fold>
      ) : null}
      {unreadCount > 0 ? (
        <Fold {...fold("unread", t`Unread`, unreadCount, false)}>
          {sections.unreadGroups.map((group) =>
            swipeable({ kind: "group", chat: group }, (actions) => (
              <ConversationRow
                key={group.id}
                title={group.name}
                preview={group.preview}
                time={formatActivityRelativeTime(group.updatedAt)}
                accessibilityLabel={group.name}
                onPress={() =>
                  openChat({
                    pathname: "/group-thread",
                    params: { groupId: group.id, name: group.name },
                  })
                }
                avatar={<GroupAvatar members={group.members} />}
                {...actions}
              />
            )),
          )}
          {sections.unreadBots.map((bot) =>
            swipeable({ kind: "bot", chat: bot }, (actions) => (
              <ConversationRow
                key={bot.id}
                title={bot.name}
                preview={bot.preview}
                time={formatActivityRelativeTime(bot.updatedAt)}
                accessibilityLabel={bot.name}
                onPress={() =>
                  openChat({ pathname: "/thread", params: { botId: bot.id, name: bot.name } })
                }
                avatar={
                  <BotAvatar
                    identity={bot.id}
                    color={bot.color}
                    avatarSet={bot.avatarSet}
                    motion="lazy"
                  />
                }
                {...actions}
              />
            )),
          )}
        </Fold>
      ) : null}
      {sections.recent.length > 0 ? (
        <Fold {...fold("recent", t`Recent`, sections.recent.length, true)}>
          {runRows(sections.recent, true)}
        </Fold>
      ) : null}
    </View>
  );
}

function Fold({
  title,
  count,
  open,
  onToggle,
  children,
}: {
  title: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const styles = useThemedStyles(createInboxStyles);
  return (
    <View>
      <View style={styles.sectionHeadingRow}>
        <SectionToggle title={title} count={count} collapsed={!open} onPress={onToggle} />
      </View>
      {open ? children : null}
    </View>
  );
}

function ActivityRow({
  run,
  bot,
  question,
  detailed,
  onPress,
  actions,
  onAction,
}: Partial<RowActions> & {
  run: RunActivityRow;
  bot?: MobileBot;
  /** The open question a waiting run asks, shown in place of the last message. */
  question?: string;
  /** Recent mixes outcomes, so its rows say how each run ended and when. */
  detailed: boolean;
  onPress: () => void;
}) {
  const status = runStatusLabel(run.status);
  const snippet = question || activityPreview(run);
  const preview = detailed ? (snippet ? `${status}: ${snippet}` : status) : snippet;
  // Compact rows hide tags, so the group stays in the title.
  const title = [run.botName, run.groupName].filter(Boolean).join(", ");
  return (
    <ConversationRow
      title={title}
      preview={preview}
      time={formatActivityRelativeTime(run.updatedAt)}
      accessibilityLabel={`${title}, ${status}`}
      onPress={onPress}
      actions={actions}
      onAction={onAction}
      avatar={
        <BotAvatar
          identity={run.botId}
          color={bot?.color ?? FALLBACK_COLOR}
          avatarSet={bot?.avatarSet}
          status={run.status}
          motion="lazy"
        />
      }
    />
  );
}
