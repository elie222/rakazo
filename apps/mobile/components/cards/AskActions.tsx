import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import { BOT_INSTRUCTIONS_MAX_LENGTH } from "@rakazo/contracts";
import { askOptionLetter, resolveAskChoice } from "@rakazo/core";
import { routineApprovalActionLabel } from "@rakazo/i18n/routine-approval";
import { typeScale } from "@rakazo/ui-tokens";
import { useState } from "react";
import type { ViewProps } from "react-native";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { AskAction } from "../../lib/cards/ask-action-label";
import { askActionLabel } from "../../lib/cards/ask-action-label";
import { native, useResolvedAppearance } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";

const styles = StyleSheet.create({
  more: {
    alignItems: "center",
    justifyContent: "center",
    minWidth: 44,
    minHeight: 44,
  },
  option: {
    alignItems: "center",
    borderRadius: 12,
    flexDirection: "row",
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  optionLabel: { ...typeScale.body, flex: 1 },
  optionLetter: {
    alignItems: "center",
    borderRadius: 7,
    height: 24,
    justifyContent: "center",
    width: 24,
  },
  optionLetterText: { fontSize: 13, fontWeight: "500" },
});

export function AskActions({
  actions,
  site,
  approval,
  instructions,
  routineUpdate,
  disabled,
  selectedAnswer,
  answerIsSeparate,
  onAnswer,
  accessibilityActions,
  onAccessibilityAction,
}: {
  actions: AskAction[];
  site?: string;
  approval: boolean;
  instructions?: string;
  routineUpdate?: boolean;
  disabled?: boolean;
  selectedAnswer?: string;
  answerIsSeparate?: boolean;
  onAnswer: (answer: string) => Promise<void>;
  accessibilityActions?: ViewProps["accessibilityActions"];
  onAccessibilityAction?: ViewProps["onAccessibilityAction"];
}) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(instructions ?? "");
  const [customOpen, setCustomOpen] = useState(false);
  const [customDraft, setCustomDraft] = useState("");
  const submitting = pendingAction !== null;
  const optionQuestion = !approval && instructions === undefined;
  const chosenOption =
    optionQuestion && selectedAnswer !== undefined
      ? resolveAskChoice(selectedAnswer, actions)
      : undefined;
  const customAnswer =
    optionQuestion &&
    selectedAnswer !== undefined &&
    !chosenOption &&
    !answerIsSeparate &&
    selectedAnswer.trim()
      ? selectedAnswer.trim()
      : undefined;
  const customLetter = askOptionLetter(actions.length);
  const always = routineUpdate && actions.some((action) => action.id === "always");
  const displayActions =
    instructions !== undefined
      ? actions.flatMap((action) =>
          action.id === "allow"
            ? [action, { id: "edit", label: editing ? t`Cancel` : t`Edit` }]
            : [action],
        )
      : actions;

  const inlineActions = always
    ? displayActions.filter((action) => action.id !== "always")
    : displayActions;

  async function submit(answer: string) {
    if (disabled || submitting) return;
    setPendingAction(answer);
    try {
      await onAnswer(answer);
    } catch (error) {
      Alert.alert(t`Could not submit answer`, errorText(error, t`Please try again.`));
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <View style={{ marginTop: 12, gap: 6 }}>
      {editing ? (
        <TextInput
          accessibilityLabel={t`Instructions`}
          multiline
          maxLength={BOT_INSTRUCTIONS_MAX_LENGTH}
          value={draft}
          onChangeText={setDraft}
          style={{ color: tokens.foreground, backgroundColor: native.fill, padding: 12 }}
        />
      ) : null}
      <View
        style={{
          flexDirection: approval ? "row" : "column",
          // Option rows stack full width; a wrapping column sizes its line to the
          // widest row's own width, which collapses stretched rows.
          flexWrap: approval ? "wrap" : "nowrap",
          gap: approval ? 6 : 8,
        }}
      >
        {inlineActions.map((action) => {
          const emphasized = action.id === "allow" || action.id === "always";
          if (instructions !== undefined)
            return (
              <NativeActionButton
                key={action.id}
                accessibilityActions={accessibilityActions}
                onAccessibilityAction={onAccessibilityAction}
                label={
                  action.id === "edit"
                    ? action.label
                    : action.id === "allow"
                      ? t`Apply`
                      : t`Dismiss`
                }
                prominence={emphasized ? "primary" : "secondary"}
                fill={false}
                disabled={disabled || submitting}
                busy={pendingAction === action.id || (action.id === "allow" && submitting)}
                onPress={() =>
                  action.id === "edit"
                    ? setEditing((value) => !value)
                    : void submit(
                        editing && action.id === "allow"
                          ? JSON.stringify({ instructions: draft })
                          : action.id,
                      )
                }
              />
            );
          const label =
            (routineUpdate && routineApprovalActionLabel(action.id)) ||
            askActionLabel(action, { approval, site });
          if (approval)
            return (
              <NativeActionButton
                key={action.id}
                accessibilityActions={accessibilityActions}
                onAccessibilityAction={onAccessibilityAction}
                label={label}
                prominence={emphasized ? "primary" : "secondary"}
                fill={false}
                disabled={disabled || submitting}
                busy={pendingAction === action.id}
                onPress={() => void submit(action.id)}
              />
            );
          // A question's options read as a list of answers, not a stack of call-to-action pills.
          const chosen = chosenOption?.id === action.id;
          // An answered question keeps only the chosen option (or inline custom answer); one closed without a choice keeps all, dimmed.
          if (customAnswer || (chosenOption && !chosen)) return null;
          const inactive = disabled || submitting;
          return (
            <Pressable
              key={action.id}
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityState={{
                disabled: inactive,
                // Options carry a selection state only once the question has an answer.
                ...(selectedAnswer === undefined ? {} : { selected: chosen }),
              }}
              accessibilityActions={accessibilityActions}
              onAccessibilityAction={onAccessibilityAction}
              disabled={inactive}
              onPress={() => void submit(action.id)}
              style={({ pressed }) => [
                styles.option,
                {
                  backgroundColor: pressed ? native.fillPressed : native.page,
                  opacity: inactive && !chosen && pendingAction !== action.id ? 0.6 : 1,
                },
              ]}
            >
              <View
                style={[
                  styles.optionLetter,
                  chosen
                    ? { backgroundColor: tokens.foreground }
                    : { borderWidth: 1, borderColor: tokens.border },
                ]}
              >
                <Text
                  style={[
                    styles.optionLetterText,
                    { color: chosen ? tokens.background : tokens.mutedForeground },
                  ]}
                >
                  {askOptionLetter(actions.indexOf(action))}
                </Text>
              </View>
              <Text
                style={[
                  styles.optionLabel,
                  { color: disabled && !chosen ? tokens.mutedForeground : tokens.foreground },
                ]}
              >
                {label}
              </Text>
              {pendingAction === action.id ? (
                <ActivityIndicator size="small" color={tokens.mutedForeground} />
              ) : null}
            </Pressable>
          );
        })}
        {customAnswer ? (
          <View accessibilityRole="text" style={[styles.option, { backgroundColor: native.page }]}>
            <View style={[styles.optionLetter, { backgroundColor: tokens.foreground }]}>
              <Text style={[styles.optionLetterText, { color: tokens.background }]}>
                {customLetter}
              </Text>
            </View>
            <Text style={[styles.optionLabel, { color: tokens.foreground }]}>{customAnswer}</Text>
          </View>
        ) : optionQuestion && !disabled && selectedAnswer === undefined ? (
          customOpen ? (
            <View style={[styles.option, { backgroundColor: native.page }]}>
              <View style={[styles.optionLetter, { borderWidth: 1, borderColor: tokens.border }]}>
                <Text style={[styles.optionLetterText, { color: tokens.mutedForeground }]}>
                  {customLetter}
                </Text>
              </View>
              <TextInput
                autoFocus
                accessibilityLabel={t`Something else`}
                placeholder={t`Something else`}
                placeholderTextColor={tokens.mutedForeground}
                value={customDraft}
                editable={!submitting}
                returnKeyType="send"
                onChangeText={setCustomDraft}
                onSubmitEditing={() => {
                  const trimmed = customDraft.trim();
                  if (trimmed) void submit(trimmed);
                }}
                onBlur={() => {
                  if (!customDraft.trim() && !submitting) setCustomOpen(false);
                }}
                style={[styles.optionLabel, { color: tokens.foreground, paddingVertical: 0 }]}
              />
              {submitting ? (
                <ActivityIndicator size="small" color={tokens.mutedForeground} />
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t`Send`}
                  disabled={!customDraft.trim()}
                  onPress={() => {
                    const trimmed = customDraft.trim();
                    if (trimmed) void submit(trimmed);
                  }}
                  style={{ opacity: customDraft.trim() ? 1 : 0.35 }}
                >
                  <NativeSymbol
                    ios="arrow.up.circle.fill"
                    android="arrow-up-circle"
                    size={24}
                    color={tokens.foreground}
                  />
                </Pressable>
              )}
            </View>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t`Something else`}
              disabled={submitting}
              onPress={() => setCustomOpen(true)}
              style={({ pressed }) => [
                styles.option,
                { backgroundColor: pressed ? native.fillPressed : native.page },
              ]}
            >
              <View style={[styles.optionLetter, { borderWidth: 1, borderColor: tokens.border }]}>
                <Text style={[styles.optionLetterText, { color: tokens.mutedForeground }]}>
                  {customLetter}
                </Text>
              </View>
              <Text style={[styles.optionLabel, { color: tokens.mutedForeground }]}>
                {t`Something else`}
              </Text>
            </Pressable>
          )
        ) : null}
        {always ? (
          <RoutineApprovalMenu
            disabled={disabled || submitting}
            busy={pendingAction === "always"}
            onApprove={() => void submit("always")}
          />
        ) : null}
      </View>
    </View>
  );
}

function RoutineApprovalMenu({
  disabled,
  busy,
  onApprove,
}: {
  disabled: boolean | undefined;
  busy: boolean;
  onApprove: () => void;
}) {
  const { t } = useLingui();
  const appearance = useResolvedAppearance();
  const tokens = mobileTokens();
  return (
    <MenuView
      actions={[
        {
          id: "always",
          title: routineApprovalActionLabel("always") ?? "",
          attributes: { disabled },
        },
      ]}
      colorScheme={appearance}
      onPressAction={onApprove}
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityState={{ disabled, busy }}
        accessibilityLabel={busy ? t`Sending…` : t`More approval options`}
        style={styles.more}
      >
        <NativeSymbol
          ios="ellipsis"
          android="ellipsis-horizontal"
          size={20}
          color={tokens.foreground}
        />
      </View>
    </MenuView>
  );
}
