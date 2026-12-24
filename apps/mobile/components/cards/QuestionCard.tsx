import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/native";
import { useQuestionCard } from "@rakazo/chat-ui/question-card";
import type { AskQuestion, CardAnswer, MessageBlock } from "@rakazo/contracts";
import { askDetailIsMarkdown, askOptionLetter, questionAnswerLabels } from "@rakazo/core";
import { mobileRadius, typeScale } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { useState } from "react";
import type { TextProps } from "react-native";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { plainAskTitle } from "../../lib/cards/ask-title";
import { readComposerDraft, writeComposerDraft } from "../../lib/composer/composer-draft";
import { native, useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { accountRpcQuery } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { NativeActionButton } from "../native/native-action-button";
import { AskOptionRow } from "./AskOptionRow";
import { ThreadCard } from "./ThreadCard";

const styles = StyleSheet.create({
  options: { gap: 8, marginTop: 4 },
  input: { ...typeScale.body, borderRadius: mobileRadius.input, padding: 12 },
  actions: { flexDirection: "row", alignItems: "center", gap: 16, marginTop: 4 },
  end: { marginStart: "auto", alignSelf: "center" },
});

type QuestionCardProps = {
  block: Extract<MessageBlock, { kind: "ask" }>;
  messageId: string;
  canAnswer: boolean;
  onAnswer: (answer: CardAnswer["answer"]) => Promise<void>;
  actionProps: Pick<TextProps, "onLongPress" | "accessibilityActions" | "onAccessibilityAction">;
  /** The plain card, for one question and for several that were closed or answered by typing. */
  children: ReactNode;
};

/** Several questions on one card: one at a time, then all their answers together. */
export function QuestionCard(props: QuestionCardProps) {
  return props.block.questions ? (
    <OwnQuestionSteps {...props} questions={props.block.questions} />
  ) : (
    props.children
  );
}

function OwnQuestionSteps(props: QuestionCardProps & { questions: AskQuestion[] }) {
  const userId = useScreenQuery(accountRpcQuery("me"), { onForeground: false }).data?.userId ?? "";
  // Unsent answers belong to one account, so the card starts over once it is known.
  return <QuestionSteps key={userId} {...props} userId={userId} />;
}

function QuestionSteps({
  block,
  questions,
  messageId,
  userId,
  canAnswer,
  onAnswer,
  actionProps,
  children,
}: QuestionCardProps & { questions: AskQuestion[]; userId: string }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const [scope] = useState(() => ({
    apiBase: currentApiBase(),
    userId,
    threadKey: `ask:${messageId}`,
  }));
  const card = useQuestionCard(
    block,
    questions,
    {
      read: () => (userId ? readComposerDraft(scope).text : ""),
      write: (draft) => void (userId && writeComposerDraft(scope, draft, [])),
    },
    onAnswer,
  );
  // Only opening the field raises the keyboard; a restored card leaves it down.
  const [typing, setTyping] = useState(false);
  const { question, current, step, last, sending, answers } = card;
  if (!answers && (block.status === "answered" || !canAnswer)) return children;

  const detail =
    block.detail && askDetailIsMarkdown(block) ? (
      <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
        {block.detail}
      </ChatMarkdown>
    ) : block.detail ? (
      <Text style={[typeScale.body, { color: tokens.foreground }]}>{block.detail}</Text>
    ) : null;
  if (answers)
    return (
      <ThreadCard sizing="thread" surface="card" gap={12}>
        {questions.map((asked, index) => {
          const labels = questionAnswerLabels(asked, answers[index]!).join(", ");
          return (
            <View key={index} style={{ gap: 2 }}>
              <Text
                {...actionProps}
                style={[typeScale.secondary, { color: tokens.mutedForeground }]}
              >
                {plainAskTitle(asked.text)}
              </Text>
              <Text
                {...actionProps}
                style={[
                  typeScale.body,
                  { color: labels ? tokens.foreground : tokens.mutedForeground },
                ]}
              >
                {labels || t`Skipped`}
              </Text>
            </View>
          );
        })}
        {detail}
      </ThreadCard>
    );

  const position = step + 1;
  const total = questions.length;
  const row = (label: string, index: number, selected: boolean, onPress: () => void) => (
    <AskOptionRow
      key={index}
      letter={question.multiple ? undefined : askOptionLetter(index)}
      label={label}
      selected={selected}
      disabled={sending}
      accessibilityState={{
        disabled: sending,
        ...(question.multiple ? { checked: selected } : { selected }),
      }}
      accessibilityActions={actionProps.accessibilityActions}
      onAccessibilityAction={actionProps.onAccessibilityAction}
      onPress={onPress}
    />
  );
  return (
    <ThreadCard sizing="thread" surface="card" gap={8}>
      <Text style={[typeScale.caption, { color: tokens.mutedForeground }]}>
        {t`${position} of ${total}`}
      </Text>
      <Text {...actionProps} style={[typeScale.cardTitle, { color: tokens.foreground }]}>
        {plainAskTitle(question.text)}
      </Text>
      {detail}
      <View key={step} style={styles.options}>
        {question.options.map((option, index) =>
          row(option.label, index, current.picked.includes(option.id), () => card.pick(option.id)),
        )}
        {row(t`Something else`, question.options.length, current.other !== undefined, () => {
          setTyping(true);
          card.toggleOther();
        })}
        {current.other !== undefined ? (
          <TextInput
            autoFocus={typing}
            accessibilityLabel={t`Your answer`}
            placeholder={t`Your answer`}
            placeholderTextColor={tokens.mutedForeground}
            value={current.other}
            editable={!sending}
            returnKeyType={last ? "send" : "next"}
            onChangeText={card.typeOther}
            onSubmitEditing={card.next}
            style={[styles.input, { color: tokens.foreground, backgroundColor: native.fill }]}
          />
        ) : null}
      </View>
      <View style={styles.actions}>
        {step > 0 ? (
          <NativeActionButton
            label={t`Back`}
            prominence="quiet"
            fill={false}
            style={{ alignSelf: "center" }}
            disabled={sending}
            onPress={card.back}
          />
        ) : null}
        <NativeActionButton
          label={current.skipped ? t`Skipped` : t`Skip`}
          prominence="quiet"
          fill={false}
          style={styles.end}
          disabled={sending || current.skipped}
          onPress={card.skip}
        />
        <NativeActionButton
          label={last ? t`Send` : t`Next`}
          fill={false}
          disabled={!card.ready}
          busy={sending}
          onPress={card.next}
        />
      </View>
      {card.error ? (
        <Text style={[typeScale.caption, { color: tokens.destructive }]}>
          {errorText(card.error, t`Could not submit answer`)}
        </Text>
      ) : null}
    </ThreadCard>
  );
}
