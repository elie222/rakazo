import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/native";
import { useQuestionCard } from "@rakazo/chat-ui/question-card";
import type { AskQuestion, CardAnswer, MessageBlock } from "@rakazo/contracts";
import { askDetailIsMarkdown, questionAnswerLabels } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { useState } from "react";
import type { TextProps } from "react-native";
import { StyleSheet, Text, View } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import { plainAskTitle } from "../../lib/cards/ask-title";
import { readComposerDraft, writeComposerDraft } from "../../lib/composer/composer-draft";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { accountRpcQuery } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { NativeActionButton } from "../native/native-action-button";
import { AskActions } from "./AskActions";
import { ThreadCard } from "./ThreadCard";

const styles = StyleSheet.create({
  controls: { flexDirection: "row", alignItems: "center", gap: 16, marginTop: 4 },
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
  const { answers, question, step, last, given, kept } = card;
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
  return (
    <ThreadCard sizing="thread" surface="card" gap={8}>
      <Text style={[typeScale.caption, { color: tokens.mutedForeground }]}>
        {t`${position} of ${total}`}
      </Text>
      <Text {...actionProps} style={[typeScale.cardTitle, { color: tokens.foreground }]}>
        {plainAskTitle(question.text)}
      </Text>
      {detail}
      <AskActions
        key={step}
        actions={question.actions}
        multiple={question.multiple}
        approval={false}
        accessibilityActions={actionProps.accessibilityActions}
        onAccessibilityAction={actionProps.onAccessibilityAction}
        onAnswer={card.answer}
        step={{
          given,
          last,
          controls: (submit, sending, typed) => (
            <View style={styles.controls}>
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
                label={t`Skip`}
                prominence="quiet"
                fill={false}
                style={styles.end}
                disabled={sending}
                onPress={() => void submit({ selectedIds: [] })}
              />
              {kept ? (
                <NativeActionButton
                  label={last ? t`Send` : t`Next`}
                  fill={false}
                  disabled={sending}
                  onPress={() => void submit(typed || kept)}
                />
              ) : null}
            </View>
          ),
        }}
      />
    </ThreadCard>
  );
}
