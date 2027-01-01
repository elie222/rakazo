import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ComponentProps, ReactNode } from "react";
import type { ViewStyle } from "react-native";
import { Pressable, Text, View } from "react-native";
import type { ComposerModel } from "../../lib/composer/composer-model";
import { useMobileTokens } from "../../lib/native/native";
import { ModelMarkIcon } from "../models/model-mark";
import { GlassSurface } from "../native/glass-surface";
import { NativeSymbol } from "../native/native-symbol";

/** The model, dictation and send: inline beside the text, or a row under it once stacked. */
export function TrailingControls({ stacked, children }: { stacked: boolean; children: ReactNode }) {
  if (!stacked) return <>{children}</>;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: 12,
        paddingBottom: 8,
      }}
    >
      {children}
    </View>
  );
}

/** The chat's model in the message box; tapping it opens the model sheet. */
export function ModelChip({
  model,
  full,
  style,
}: {
  model: ComposerModel;
  full: boolean;
  style?: ViewStyle;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const name = model.label;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t`Model: ${ph({ model: name })}`}
      accessibilityValue={model.thinking ? { text: model.thinking } : undefined}
      hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
      onPress={model.onPress}
      style={[
        {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          height: 32,
          flexShrink: 1,
        },
        style,
      ]}
    >
      <ModelMarkIcon mark={model.mark} size={18} color={tokens.foreground} />
      {full ? (
        <Text numberOfLines={1} style={{ color: tokens.foreground, fontSize: 14, flexShrink: 1 }}>
          {name}
        </Text>
      ) : null}
      {full && model.thinking ? (
        <Text numberOfLines={1} style={{ color: tokens.mutedForeground, fontSize: 14 }}>
          {model.thinking}
        </Text>
      ) : null}
      <NativeSymbol
        ios="chevron.down"
        android="chevron-down"
        size={11}
        color={tokens.mutedForeground}
      />
    </Pressable>
  );
}

export function ComposerActionPill({
  label,
  hitSlop,
  marginBottom,
  onPress,
  pillStyle,
  icon,
  glass,
}: {
  label: string;
  hitSlop: number;
  marginBottom: number;
  onPress: () => void;
  pillStyle: ViewStyle;
  icon: {
    ios: ComponentProps<typeof NativeSymbol>["ios"];
    android: ComponentProps<typeof NativeSymbol>["android"];
    size: number;
    color: string;
  };
  glass?: { tint: string; fallbackBg: string };
}) {
  const inner = (
    <NativeSymbol ios={icon.ios} android={icon.android} size={icon.size} color={icon.color} />
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={hitSlop}
      onPress={onPress}
      style={{ marginBottom }}
    >
      {glass ? (
        <GlassSurface
          tint={glass.tint}
          style={pillStyle}
          fallbackStyle={{ backgroundColor: glass.fallbackBg }}
        >
          {inner}
        </GlassSurface>
      ) : (
        <View style={pillStyle}>{inner}</View>
      )}
    </Pressable>
  );
}

export function SkillChip({ name, onRemove }: { name: string; onRemove: () => void }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  return (
    <View
      testID="skill-chip"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        backgroundColor: tokens.muted,
        borderRadius: 999,
        paddingHorizontal: 10,
        paddingVertical: 5,
        maxWidth: "100%",
      }}
    >
      <NativeSymbol ios="cube" android="cube-outline" size={13} color={tokens.mutedForeground} />
      <Text numberOfLines={1} style={{ color: tokens.foreground, fontSize: 13, flexShrink: 1 }}>
        {name}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t`Remove skill ${ph({ name })}`}
        hitSlop={8}
        onPress={onRemove}
      >
        <NativeSymbol ios="xmark" android="close" size={12} color={tokens.mutedForeground} />
      </Pressable>
    </View>
  );
}
