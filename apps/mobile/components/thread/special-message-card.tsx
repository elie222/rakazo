import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown, useNativeLinkConfirm } from "@rakazo/chat-ui/native";
import type { MessageBlock, RpcInput } from "@rakazo/contracts";
import { cloudAgentHttpsUrl, helperCardState, displayName as safeDisplayName } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import { useEffect, useRef, useState } from "react";
import type { ViewInstance } from "react-native";
import { ActivityIndicator, Alert, Pressable, Text, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import type { MobileBot, MobileSnapshot } from "../../lib/api/mobile-types";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { UserBubble } from "../../lib/messages/user-bubble";
import { withUserBubble } from "../../lib/messages/user-bubble";
import { useResolvedAppearance } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { PhoneCallCard } from "../cards/PhoneCallCard";
import { BotMention } from "../messages/bot-mention";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import type { MessageActionProps } from "./message-bubble";
import type { MessageRowActions } from "./message-row";

// A running helper's live card and the saved message that replaces it have different ids, so
// its row mounts again when the helper finishes. Remember open cards by agent id across that.
const openHelpers = new Set<string>();

export type SpecialMessageBlock = Extract<
  MessageBlock,
  { kind: "subagent" | "child_bot" | "cloud_agent" | "phone_call" }
>;

export function isSpecialMessageBlock(block: MessageBlock): block is SpecialMessageBlock {
  return (
    block.kind === "subagent" ||
    block.kind === "child_bot" ||
    block.kind === "cloud_agent" ||
    block.kind === "phone_call"
  );
}

type SpecialMessageCardProps = {
  special: SpecialMessageBlock;
  actionProps: MessageActionProps;
  bots: MobileBot[];
  members?: MobileSnapshot["members"];
  onOpenBot: (botId: string, name: string) => void;
  onHelperToggle?: MessageRowActions["helperToggle"];
  userBubble?: UserBubble;
  /** A background helper's card: the bot chat and card message that Stop names. */
  stopHelper?: RpcInput<"threads/stopHelper">;
};

function HelperMessageCard({
  special,
  actionProps,
  onHelperToggle,
  userBubble,
  stopHelper,
}: Pick<SpecialMessageCardProps, "actionProps" | "onHelperToggle" | "userBubble" | "stopHelper"> & {
  special: Extract<MessageBlock, { kind: "subagent" }>;
}) {
  const colorScheme = useResolvedAppearance();
  const tokens = withUserBubble(mobileTokens(), userBubble);
  const { t } = useLingui();
  const helperHeader = useRef<ViewInstance>(null);
  const helperCard = useRef<ViewInstance>(null);
  const helperReducedMotion = useReducedMotion();
  const [subagentOpen, setSubagentOpen] = useState(() => openHelpers.has(special.agentId));
  const helperRotation = useSharedValue(subagentOpen ? 180 : 0);
  useEffect(() => {
    helperRotation.value = helperReducedMotion
      ? subagentOpen
        ? 180
        : 0
      : withTiming(subagentOpen ? 180 : 0, { duration: 150 });
  }, [subagentOpen, helperReducedMotion, helperRotation]);
  const helperChevronStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${helperRotation.value}deg` }],
  }));
  // The card settles from the chat's events once the helper stops, so a stop that went through
  // stays busy until then.
  const stop = useSave({
    save: (input: NonNullable<typeof stopHelper>, send) => send("threads/stopHelper", input),
    closesScreen: true,
    onFailed: (error) => Alert.alert(t`Could not stop`, errorText(error)),
  });
  const running = special.status === "running";
  const { stopped, failed, body } = helperCardState(special);
  return (
    <Pressable
      {...actionProps}
      ref={helperCard}
      collapsable={false}
      style={{
        width: "100%",
        borderRadius: 18,
        backgroundColor: tokens.card,
      }}
    >
      <Pressable
        {...actionProps}
        onPress={() => {
          const toggle = () => {
            if (subagentOpen) openHelpers.delete(special.agentId);
            else openHelpers.add(special.agentId);
            setSubagentOpen(!subagentOpen);
          };
          if (onHelperToggle) {
            onHelperToggle(
              (done) =>
                helperHeader.current?.measureInWindow((_x, y) => {
                  helperCard.current?.measureInWindow((_cardX, cardY, _width, height) =>
                    done(y, cardY + height),
                  );
                }),
              toggle,
              !subagentOpen,
            );
          } else toggle();
        }}
        accessibilityRole="button"
        accessibilityState={{ expanded: subagentOpen }}
        style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 14, minHeight: 44 }}
      >
        <View ref={helperHeader} collapsable={false}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 1,
                flexGrow: 1,
                gap: 6,
              }}
            >
              {running && !helperReducedMotion ? (
                <ActivityIndicator size="small" color={tokens.mutedForeground} />
              ) : (
                <NativeSymbol
                  ios="arrow.triangle.branch"
                  android="git-branch-outline"
                  size={16}
                  color={tokens.mutedForeground}
                />
              )}
              <Text
                numberOfLines={subagentOpen ? undefined : 1}
                style={{
                  flexShrink: 1,
                  color: running ? tokens.foreground : tokens.mutedForeground,
                  ...typeScale.cardTitle,
                }}
              >
                {safeDisplayName(special.name, t`subagent`)}
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text
                style={{
                  color: failed ? tokens.destructive : tokens.mutedForeground,
                  ...typeScale.caption,
                }}
              >
                {running
                  ? t`Running`
                  : stopped
                    ? t`Stopped`
                    : special.status === "failed"
                      ? t`Failed`
                      : special.status === "completed"
                        ? t`Completed`
                        : special.status}
              </Text>
              <Animated.View style={helperChevronStyle}>
                <NativeSymbol
                  ios="chevron.down"
                  android="chevron-down"
                  size={12}
                  color={tokens.mutedForeground}
                />
              </Animated.View>
            </View>
          </View>
          {special.task ? (
            <Text
              numberOfLines={subagentOpen ? undefined : 1}
              style={{ color: tokens.mutedForeground, marginTop: 6, ...typeScale.secondary }}
            >
              {special.task}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {running && stopHelper ? (
        <NativeActionButton
          label={t`Stop`}
          prominence="secondary"
          size="compact"
          busy={stop.pending}
          style={{ marginHorizontal: 16, marginBottom: 14 }}
          onPress={() => stop.run(stopHelper)}
        />
      ) : null}
      {subagentOpen && special.activity?.length ? (
        <View style={{ paddingHorizontal: 16, paddingBottom: 14, gap: 4 }}>
          <Text style={{ color: tokens.mutedForeground, ...typeScale.caption }}>{t`Activity`}</Text>
          {special.activity.map((step, i) => (
            <Text key={i} style={{ color: tokens.foreground, ...typeScale.secondary }}>
              {step.label}
              {step.count > 1 ? ` ×${step.count}` : ""}
            </Text>
          ))}
        </View>
      ) : null}
      {subagentOpen && body ? (
        <View style={{ paddingHorizontal: 16, paddingBottom: 14, marginTop: -6 }}>
          <ChatMarkdown palette={tokens} colorScheme={colorScheme} streaming={running}>
            {body}
          </ChatMarkdown>
        </View>
      ) : null}
    </Pressable>
  );
}

export function SpecialMessageCard(props: SpecialMessageCardProps) {
  const { special, actionProps, bots, members, onOpenBot, userBubble } = props;
  const tokens = withUserBubble(mobileTokens(), userBubble);
  const { t } = useLingui();
  const openLink = useNativeLinkConfirm();
  if (special.kind === "subagent") return <HelperMessageCard {...props} special={special} />;
  if (special.kind === "phone_call") return <PhoneCallCard block={special} />;
  if (special.kind === "cloud_agent") {
    const title = special.title || t`Cloud agent`;
    const statusLabel =
      special.status === "running"
        ? t`running`
        : special.status === "finished"
          ? t`finished`
          : special.status === "cancelled"
            ? t`cancelled`
            : special.status === "expired"
              ? t`expired`
              : t`failed`;
    const running = special.status === "running";
    const failed = special.status !== "running" && special.status !== "finished";
    const prHref = cloudAgentHttpsUrl(special.prUrl);
    const agentHref = cloudAgentHttpsUrl(special.url);
    const href = prHref ?? agentHref;
    const missing = special.missingFiles;
    const card = (
      <Pressable
        {...actionProps}
        onPress={() => {
          if (href) openLink(href);
        }}
        testID="cloud-agent-card"
        accessibilityRole={href ? "link" : "text"}
        accessibilityLabel={`${title}: ${statusLabel}`}
        disabled={!href}
        style={{
          width: "100%",
          borderRadius: 18,
          backgroundColor: tokens.card,
          paddingHorizontal: 16,
          paddingVertical: 14,
        }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ flexShrink: 1, color: tokens.cardForeground, ...typeScale.cardTitle }}>
            {title}
          </Text>
          <Text
            style={{
              color: failed ? tokens.destructive : running ? tokens.warning : tokens.success,
              ...typeScale.caption,
            }}
          >
            {statusLabel}
          </Text>
        </View>
        {prHref ? (
          <Text style={{ color: tokens.mutedForeground, marginTop: 8, ...typeScale.secondary }}>
            {t`Pull request`}
          </Text>
        ) : special.branch ? (
          <Text style={{ color: tokens.mutedForeground, marginTop: 8, ...typeScale.secondary }}>
            {special.branch}
          </Text>
        ) : null}
      </Pressable>
    );
    if (!missing) return card;
    const missingLabel = t`${plural(missing.length, {
      0: "Any files it made could not be copied",
      one: "# file could not be copied",
      other: "# files could not be copied",
    })}`;
    return (
      <View style={{ width: "100%", gap: 4 }}>
        {card}
        <View style={{ alignItems: "flex-start", paddingHorizontal: 16 }}>
          <Text numberOfLines={4} style={{ color: tokens.mutedForeground, ...typeScale.caption }}>
            {[missingLabel, missing.join(", ")].filter(Boolean).join("\n")}
          </Text>
          {agentHref ? (
            <NativeActionButton
              label={t`Open agent`}
              prominence="plain"
              size="compact"
              onPress={() => openLink(agentHref)}
            />
          ) : null}
        </View>
      </View>
    );
  }
  if (special.kind === "child_bot") {
    return (
      <Text
        {...actionProps}
        style={{
          alignSelf: "flex-start",
          paddingHorizontal: 4,
          color: tokens.mutedForeground,
          ...typeScale.body,
        }}
      >
        <BotMention
          block={special}
          color={
            bots.find((bot) => bot.id === special.botId)?.color ??
            members?.find((member) => member.botId === special.botId)?.color
          }
          tokens={tokens}
          onOpenBot={onOpenBot}
        />
        {special.status === "archived"
          ? ` ${t`archived`}`
          : special.status === "deleted"
            ? ` ${t`deleted`}`
            : null}
      </Text>
    );
  }
  return null;
}
