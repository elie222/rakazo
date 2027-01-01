import type { ThreadPromptSuggestion } from "@rakazo/contracts";
import { Pressable, StyleSheet, Text } from "react-native";
import { useMobileTokens } from "../../lib/native/native";

export function PromptSuggestionChip({
  suggestion,
  consumedRunId,
  visible,
  onAccept,
}: {
  suggestion: ThreadPromptSuggestion | null | undefined;
  consumedRunId: string | null;
  visible: boolean;
  onAccept: (suggestion: ThreadPromptSuggestion) => void;
}) {
  const tokens = useMobileTokens();
  if (!visible || !suggestion || suggestion.runId === consumedRunId) return null;
  return (
    <Pressable
      testID="prompt-suggestion-chip"
      accessibilityRole="button"
      accessibilityLabel={suggestion.text}
      onPress={() => onAccept(suggestion)}
      style={({ pressed }) => ({
        alignSelf: "flex-start",
        maxWidth: "100%",
        marginBottom: 6,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 16,
        borderCurve: "continuous",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: tokens.border,
        backgroundColor: pressed ? tokens.muted : tokens.card,
      })}
    >
      <Text
        numberOfLines={2}
        style={{
          fontSize: 14,
          lineHeight: 19,
          color: tokens.mutedForeground,
        }}
      >
        {suggestion.text}
      </Text>
    </Pressable>
  );
}
