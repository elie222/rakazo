import { useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { typeScale } from "@rakazo/ui-tokens";
import { useState } from "react";
import type { ViewProps } from "react-native";
import { Alert, StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import {
  choiceCardOptions,
  DISMISSED_CHOICE_ANSWER_ID,
} from "../../lib/messages/message-presentation";
import { native, useMobileTokens } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { GlassIconButton } from "../native/glass-icon-button";
import { NativeSymbol } from "../native/native-symbol";
import { AskOptionRow } from "./AskOptionRow";
import { ThreadCard } from "./ThreadCard";

const styles = StyleSheet.create({
  header: { alignItems: "flex-start", flexDirection: "row", gap: 8 },
  heading: { flex: 1, gap: 2 },
  options: { gap: 8 },
  question: typeScale.cardTitle,
  subtitle: typeScale.secondary,
});

export function ChoiceCard({
  botId,
  block,
  onDismissed,
  onDone,
  accessibilityActions,
  onAccessibilityAction,
}: {
  botId: string;
  block: Extract<MessageBlock, { kind: "choice" }>;
  onDismissed?: () => void;
  onDone?: () => void | Promise<void>;
  accessibilityActions?: ViewProps["accessibilityActions"];
  onAccessibilityAction?: ViewProps["onAccessibilityAction"];
}) {
  const { t } = useLingui();
  const readOnly = useThreadReadOnly();
  const tokens = useMobileTokens();
  // Shows the outcome before the thread stream delivers the updated block.
  const [localAnswerId, setLocalAnswerId] = useState<string>();
  const answerId = block.answerId ?? localAnswerId;
  // Dismissing records the server's dismissed answer id, so both outcomes share this path.
  const choice = useSave({
    save: async (optionId: string, send) => {
      if (optionId === DISMISSED_CHOICE_ANSWER_ID) await send("onboarding/dismissFocus", { botId });
      else await send("onboarding/choose", { botId, optionId });
    },
    onSaved: (_, optionId) => {
      setLocalAnswerId(optionId);
      if (optionId === DISMISSED_CHOICE_ANSWER_ID) onDismissed?.();
      void onDone?.();
    },
    onFailed: (reason) =>
      Alert.alert(t`Could not complete action`, errorText(reason, t`Please try again.`)),
  });
  const busy = choice.pending;
  if (answerId === DISMISSED_CHOICE_ANSWER_ID) return null;

  function submit(optionId: string) {
    if (!readOnly && !answerId) choice.run(optionId);
  }

  return (
    <ThreadCard testID="choice-card" sizing="thread" gap={10}>
      <View style={styles.header}>
        <View style={styles.heading}>
          <Text
            accessibilityRole="header"
            accessibilityActions={accessibilityActions}
            onAccessibilityAction={onAccessibilityAction}
            style={[styles.question, { color: tokens.foreground }]}
          >
            {block.question}
          </Text>
          {block.subtitle ? (
            <Text style={[styles.subtitle, { color: tokens.mutedForeground }]}>
              {block.subtitle}
            </Text>
          ) : null}
        </View>
        {!readOnly && !answerId ? (
          <GlassIconButton
            testID="choice-card-dismiss"
            accessibilityLabel={t`Dismiss`}
            ios="xmark"
            android="close"
            size={30}
            iconSize={13}
            fallbackStyle={{ backgroundColor: native.fillPressed }}
            disabled={busy}
            onPress={() => submit(DISMISSED_CHOICE_ANSWER_ID)}
          />
        ) : null}
      </View>
      <View style={styles.options}>
        {choiceCardOptions({ ...block, answerId }).map((option) => {
          const chosen = option.id === answerId;
          return (
            <AskOptionRow
              key={option.id}
              letter={option.letter}
              label={option.label}
              selected={chosen}
              muted={chosen}
              dimmed={busy}
              disabled={readOnly || busy || chosen}
              accessibilityState={{ disabled: readOnly || busy || chosen, selected: chosen }}
              onPress={() => submit(option.id)}
              trailing={
                chosen ? (
                  <NativeSymbol
                    ios="checkmark"
                    android="checkmark"
                    size={15}
                    color={tokens.mutedForeground}
                  />
                ) : null
              }
            />
          );
        })}
      </View>
    </ThreadCard>
  );
}
