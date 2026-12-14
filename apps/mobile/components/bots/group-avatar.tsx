import type { BotAvatarSet } from "@autobots/contracts";
import type { GroupAvatarSlot } from "@autobots/core";
import { groupAvatarLayout } from "@autobots/core";
import { memo } from "react";
import type { ViewStyle } from "react-native";
import { StyleSheet, Text, View } from "react-native";
import { native, useThemedStyles } from "../../lib/native/native";
import { NativeSymbol } from "../native/native-symbol";
import { BotAvatar } from "./bot-avatar";

export interface GroupAvatarMember {
  botId?: string;
  name?: string;
  color: string;
  avatarSet?: BotAvatarSet;
  status?: string;
}

export const GroupAvatar = memo(function GroupAvatar({
  members,
  size = 54,
}: {
  members: GroupAvatarMember[];
  size?: number;
}) {
  const styles = useThemedStyles(createGroupAvatarStyles);
  const firstMember = members[0];
  if (!firstMember) {
    return (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[
          styles.fallback,
          {
            width: size,
            height: size,
            borderRadius: size / 2,
          },
        ]}
      >
        <NativeSymbol
          ios="person.2.fill"
          android="people"
          size={Math.round(size * 0.45)}
          color={native.secondaryLabel}
        />
      </View>
    );
  }

  if (members.length === 1) {
    return (
      <BotAvatar
        color={firstMember.color}
        avatarSet={firstMember.avatarSet}
        identity={firstMember.botId ?? firstMember.name}
        size={size}
        status={firstMember.status}
      />
    );
  }

  const layout = groupAvatarLayout(members);
  const miniSize = Math.round(size * layout.scale);
  const place = (slot: GroupAvatarSlot): ViewStyle => ({
    ...(slot.x === "end"
      ? { right: 0 }
      : { left: slot.x === "center" ? (size - miniSize) / 2 : 0 }),
    ...(slot.y === "end" ? { bottom: 0 } : { top: 0 }),
  });

  return (
    <View style={{ width: size, height: size, position: "relative" }}>
      {layout.shown.map(({ member, slot }, index) => (
        <View
          key={member.botId ?? index}
          style={{
            position: "absolute",
            ...place(slot),
            zIndex: index + 1,
          }}
        >
          <BotAvatar
            color={member.color}
            avatarSet={member.avatarSet}
            identity={member.botId ?? member.name}
            size={miniSize}
            status={member.status}
          />
        </View>
      ))}
      {layout.more > 0 ? (
        <View
          style={{
            position: "absolute",
            right: 0,
            bottom: 0,
            zIndex: 3,
            width: miniSize,
            height: miniSize,
            borderRadius: miniSize / 2,
            backgroundColor: native.fillPressed,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: native.label, fontSize: 10, fontWeight: "600" }}>
            +{layout.more}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

function createGroupAvatarStyles() {
  return StyleSheet.create({
    fallback: {
      backgroundColor: native.fillPressed,
      alignItems: "center",
      justifyContent: "center",
    },
  });
}
