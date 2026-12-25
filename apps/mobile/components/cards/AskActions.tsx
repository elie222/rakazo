import { useLingui } from "@lingui/react/macro";
import type { AskStep } from "@rakazo/chat-ui/question-card";
import { useAskDraft } from "@rakazo/chat-ui/question-card";
import type { CardAnswer } from "@rakazo/contracts";
import { BOT_INSTRUCTIONS_MAX_LENGTH } from "@rakazo/contracts";
import {
  approvalMenuAnswers,
  askOptionLetter,
  inlineCustomAskAnswer,
  resolveAskChoice,
  toggleAskChoice,
} from "@rakazo/core";
import { routineApprovalActionLabel } from "@rakazo/i18n/routine-approval";
import { mobileRadius, typeScale } from "@rakazo/ui-tokens";
import { useState } from "react";
import type { ViewProps } from "react-native";
import { ActivityIndicator, Alert, Pressable, StyleSheet, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import type { AskAction } from "../../lib/cards/ask-action-label";
import { askActionLabel } from "../../lib/cards/ask-action-label";
import { native, useMobileTokens } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { AskOptionRow } from "./AskOptionRow";

/** The second tap of a double tap lands on whatever took the place of the first. */
const DOUBLE_TAP_MS = 300;

const styles = StyleSheet.create({
  optionLabel: { ...typeScale.body, flex: 1 },
  controls: { flexDirection: "row", alignItems: "center", gap: 16, marginTop: 4 },
  end: { marginStart: "auto", alignSelf: "center" },
});

export function AskActions({
  actions,
  site,
  approval,
  instructions,
  routineUpdate,
  emailEnvelope,
  disabled,
  selectedAnswer,
  multiple,
  selectedIds,
  otherAnswer,
  answerIsSeparate,
  step,
  onAnswer,
  accessibilityActions,
  onAccessibilityAction,
}: {
  actions: AskAction[];
  site?: string;
  approval: boolean;
  instructions?: string;
  routineUpdate?: boolean;
  emailEnvelope?: boolean;
  disabled?: boolean;
  selectedAnswer?: string;
  multiple?: boolean;
  selectedIds?: string[];
  otherAnswer?: string;
  answerIsSeparate?: boolean;
  step?: AskStep;
  onAnswer: (answer: CardAnswer["answer"]) => Promise<void>;
  accessibilityActions?: ViewProps["accessibilityActions"];
  onAccessibilityAction?: ViewProps["onAccessibilityAction"];
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(instructions ?? "");
  const { picked, customOpen, customDraft, skipped, selection, typing, change, pickOne } =
    useAskDraft(step);
  const [shownAt] = useState(() => performance.now());
  const tap = (act: () => void) => () => {
    if (!step?.turn || performance.now() - shownAt >= DOUBLE_TAP_MS) act();
  };
  const submitting = pendingAction !== null;
  const optionQuestion = !approval && instructions === undefined && actions.length > 0;
  const choosing =
    optionQuestion && (multiple || step) && !disabled && selectedAnswer === undefined;
  const chosenOption =
    optionQuestion && selectedAnswer !== undefined
      ? resolveAskChoice(selectedAnswer, actions)
      : undefined;
  const customAnswer =
    optionQuestion && !selectedIds
      ? inlineCustomAskAnswer(selectedAnswer, actions, answerIsSeparate)
      : undefined;
  const customLetter = askOptionLetter(actions.length);
  // An approval's answers stack at one width; a phone has no room for three in a row.
  const stacked = approval && !routineUpdate && !emailEnvelope && instructions === undefined;
  const row = approval && !stacked;
  // These sit in the menu beside the card's title (AskTitle).
  const menuAnswers = approvalMenuAnswers({ routineUpdate, emailEnvelope, actions });
  const displayActions =
    instructions !== undefined
      ? actions.flatMap((action) =>
          action.id === "allow"
            ? [action, { id: "edit", label: editing ? t`Cancel` : t`Edit` }]
            : [action],
        )
      : actions;

  const inlineActions = displayActions.filter((action) => !menuAnswers.includes(action.id));

  async function submit(answer: CardAnswer["answer"]) {
    if (disabled || submitting) return;
    setPendingAction(typeof answer === "string" ? answer : "");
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
          flexDirection: row ? "row" : "column",
          // Option rows stack full width; a wrapping column sizes its line to the
          // widest row's own width, which collapses stretched rows.
          flexWrap: row ? "wrap" : "nowrap",
          gap: approval ? 6 : 8,
        }}
      >
        {inlineActions.map((action) => {
          const emphasized = action.id === "allow";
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
                fill={stacked}
                disabled={disabled || submitting}
                busy={pendingAction === action.id}
                onPress={() => void submit(action.id)}
              />
            );
          // A question's options read as a list of answers, not a stack of call-to-action pills.
          const chosen = choosing
            ? picked.includes(action.id)
            : (selectedIds?.includes(action.id) ?? chosenOption?.id === action.id);
          // An answered question keeps only the chosen option (or inline custom answer); one closed without a choice keeps all, dimmed.
          if (customAnswer || ((selectedIds || chosenOption) && !chosen)) return null;
          const inactive = disabled || submitting;
          return (
            <AskOptionRow
              key={action.id}
              letter={multiple ? undefined : askOptionLetter(actions.indexOf(action))}
              label={label}
              selected={chosen}
              muted={Boolean(disabled && !chosen)}
              dimmed={Boolean(inactive && !chosen && pendingAction !== action.id)}
              disabled={inactive}
              accessibilityState={{
                disabled: inactive,
                ...(multiple
                  ? { checked: chosen }
                  : selectedAnswer !== undefined || step
                    ? { selected: chosen }
                    : {}),
              }}
              accessibilityActions={accessibilityActions}
              onAccessibilityAction={onAccessibilityAction}
              onPress={tap(() =>
                choosing
                  ? multiple
                    ? change({ picked: toggleAskChoice(picked, action.id) })
                    : pickOne(action.id)
                  : void submit(action.id),
              )}
              trailing={
                pendingAction === action.id ? (
                  <ActivityIndicator size="small" color={tokens.mutedForeground} />
                ) : null
              }
            />
          );
        })}
        {otherAnswer ? (
          <AskOptionRow label={otherAnswer} selected />
        ) : choosing ? (
          <>
            <AskOptionRow
              letter={multiple ? undefined : customLetter}
              label={t`Something else`}
              selected={customOpen}
              dimmed={Boolean(step && submitting && !customOpen)}
              disabled={submitting}
              accessibilityState={{ checked: customOpen, disabled: submitting }}
              onPress={tap(() => (multiple ? change({ customOpen: !customOpen }) : pickOne()))}
            />
            {customOpen ? (
              <TextInput
                autoFocus={typing}
                accessibilityLabel={t`Your answer`}
                placeholder={t`Your answer`}
                placeholderTextColor={tokens.mutedForeground}
                value={customDraft}
                onChangeText={(customDraft) => change({ customDraft })}
                editable={!submitting}
                returnKeyType={step && !step.last ? "next" : "send"}
                onSubmitEditing={() => {
                  if (selection) void submit(selection);
                }}
                style={[
                  typeScale.body,
                  {
                    borderRadius: mobileRadius.input,
                    color: tokens.foreground,
                    backgroundColor: native.fill,
                    padding: 12,
                  },
                ]}
              />
            ) : null}
            <NativeActionButton
              label={step && !step.last ? t`Next` : t`Send`}
              prominence="primary"
              fill
              disabled={submitting || !selection}
              busy={submitting}
              onPress={tap(() => selection && void submit(selection))}
            />
            {step ? (
              <View style={styles.controls}>
                {step.back ? (
                  <NativeActionButton
                    label={t`Back`}
                    prominence="quiet"
                    fill={false}
                    style={{ alignSelf: "center" }}
                    disabled={submitting}
                    onPress={tap(step.back)}
                  />
                ) : null}
                <NativeActionButton
                  label={skipped ? t`Skipped` : t`Skip`}
                  prominence="quiet"
                  fill={false}
                  style={styles.end}
                  disabled={submitting || skipped}
                  onPress={tap(step.skip)}
                />
              </View>
            ) : null}
          </>
        ) : customAnswer ? (
          <AskOptionRow
            letter={multiple ? undefined : customLetter}
            label={customAnswer}
            selected
          />
        ) : optionQuestion && !disabled && selectedAnswer === undefined ? (
          customOpen ? (
            <AskOptionRow
              letter={customLetter}
              trailing={
                submitting ? (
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
                )
              }
            >
              <TextInput
                autoFocus
                accessibilityLabel={t`Something else`}
                placeholder={t`Something else`}
                placeholderTextColor={tokens.mutedForeground}
                value={customDraft}
                editable={!submitting}
                returnKeyType="send"
                onChangeText={(customDraft) => change({ customDraft })}
                onSubmitEditing={() => {
                  const trimmed = customDraft.trim();
                  if (trimmed) void submit(trimmed);
                }}
                onBlur={() => {
                  if (!customDraft.trim() && !submitting) change({ customOpen: false });
                }}
                style={[styles.optionLabel, { color: tokens.foreground, paddingVertical: 0 }]}
              />
            </AskOptionRow>
          ) : (
            <AskOptionRow
              letter={customLetter}
              label={t`Something else`}
              muted
              disabled={submitting}
              onPress={() => change({ customOpen: true })}
            />
          )
        ) : null}
      </View>
    </View>
  );
}
