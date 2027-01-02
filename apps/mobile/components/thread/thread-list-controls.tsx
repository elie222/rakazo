import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { isRunWorking } from "@rakazo/core";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { MobileBot } from "../../lib/api/mobile-types";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { ActivityMarkBot } from "../bots/activity-mark";
import { ActivityMark } from "../bots/activity-mark";
import { ScrollToBottomButton } from "./scroll-to-bottom-button";

/** Resolves the bots currently working on a reply for the thread footer. */
export function threadWorkingBots({
  inGroup,
  titleBot,
  currentBotStatus,
  hasLiveProgress,
  retryLabel,
  workingGroupBots,
}: {
  inGroup: boolean;
  titleBot?: { id: string; name: string; color: string; avatarSet?: MobileBot["avatarSet"] };
  currentBotStatus?: MobileBot["status"];
  hasLiveProgress: boolean;
  retryLabel?: string;
  workingGroupBots: ReadonlyArray<{
    botId: string;
    name: string;
    color: string;
    avatarSet?: MobileBot["avatarSet"];
    status?: MobileBot["status"];
  }>;
}): Array<ActivityMarkBot & { name: string }> {
  if (
    !inGroup &&
    titleBot &&
    isRunWorking(currentBotStatus) &&
    (!hasLiveProgress || Boolean(retryLabel))
  ) {
    return [
      {
        id: titleBot.id,
        name: titleBot.name,
        color: titleBot.color,
        avatarSet: titleBot.avatarSet,
        status: currentBotStatus,
      },
    ];
  }
  if (!inGroup) return [];
  return workingGroupBots.map((bot) => ({
    id: bot.botId,
    name: bot.name,
    color: bot.color,
    avatarSet: bot.avatarSet,
    status: bot.status,
  }));
}

/** The bots still working on a reply, under the newest message. */
export function ThreadWorkingFooter({
  bots,
  label,
  atBottom,
}: {
  bots: ReadonlyArray<ActivityMarkBot & { name?: string }>;
  label: string;
  atBottom: boolean;
}) {
  const { t } = useLingui();
  if (bots.length === 0) return null;
  const working =
    bots.length === 1
      ? t`${ph({ name: bots[0]?.name ?? t`Agent` })} is working`
      : t`${ph({ count: bots.length })} agents working`;
  return (
    <View
      accessible
      accessibilityLabel={`${working}. ${label}`}
      accessibilityRole="text"
      style={{ minHeight: 40, marginTop: 12, justifyContent: "center" }}
    >
      <ActivityMark bots={bots} atBottom={atBottom} label={label} />
    </View>
  );
}

export function LoadEarlierButton({ loading, onPress }: { loading: boolean; onPress: () => void }) {
  const tokens = mobileTokens();
  const { t } = useLingui();
  return (
    <Pressable
      accessibilityRole="button"
      disabled={loading}
      onPress={onPress}
      style={{
        alignSelf: "center",
        alignItems: "center",
        flexDirection: "row",
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
      }}
    >
      {loading ? (
        <ActivityIndicator color={tokens.mutedForeground} accessibilityLabel={t`Loading…`} />
      ) : null}
      <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
        {t`Load earlier messages`}
      </Text>
    </Pressable>
  );
}

/** Floats over the column's trailing corner, with a dot while newer messages wait below. */
export function JumpToLatestButton({
  bottomInset,
  insetEnd,
  unread,
  onPress,
}: {
  bottomInset: number;
  /** Distance from the trailing screen edge to the chat column. */
  insetEnd: number;
  unread: boolean;
  onPress: () => void;
}) {
  const tokens = mobileTokens();
  const { t } = useLingui();
  return (
    <View style={{ position: "absolute", end: insetEnd, bottom: bottomInset + 12 }}>
      <ScrollToBottomButton
        accessibilityLabel={unread ? t`Jump to latest, new messages` : t`Jump to latest`}
        onPress={onPress}
      />
      {unread ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 3,
            end: 3,
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: tokens.primary,
          }}
        />
      ) : null}
    </View>
  );
}
