import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/native";
import { useQuestionCard } from "@rakazo/chat-ui/question-card";
import type { AskQuestion, CardAnswer, LoginFieldInput } from "@rakazo/contracts";
import { normalizeOneTimeCode, vaultKind } from "@rakazo/contracts";
import {
  askDetailIsMarkdown,
  isQuestionAskBlock,
  isSecretAskBlock,
  questionAnswerLabels,
  siteHost,
} from "@rakazo/core";
import { secretAnswerErrorText } from "@rakazo/i18n/vault";
import { fontWeight, typeScale } from "@rakazo/ui-tokens";
import { useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { errorText } from "../../lib/api/user-error";
import { plainAskTitle } from "../../lib/cards/ask-title";
import { readComposerDraft, writeComposerDraft } from "../../lib/composer/composer-draft";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { secretDestinationLabel } from "../../lib/vault/secret-destination";
import { secretFieldTraits } from "../../lib/vault/secret-field-traits";
import { vaultKindSymbol } from "../../lib/vault/vault";
import { AskActions } from "../cards/AskActions";
import { SecretAskSheet } from "../cards/secret-ask-sheet";
import { ThreadCard } from "../cards/ThreadCard";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { VaultItemEditor } from "../vault/vault-item-editor";
import { VaultTile } from "../vault/vault-tile";
import type { MessageActionProps } from "./message-bubble";

type AskBlockProps = {
  ask: Extract<MobileMessage["blocks"][number], { kind: "ask" }>;
  messageId?: string;
  userId?: string;
  canAnswer: boolean;
  /** Nobody can answer the card any more. */
  closed?: boolean;
  answerIsSeparate?: boolean;
  canDismiss: boolean;
  onAnswer: (
    answer: CardAnswer["answer"],
    fields?: readonly LoginFieldInput[],
    remember?: false,
  ) => Promise<void>;
  /** Turns down a secret request without a value. */
  onDismiss: () => Promise<void>;
  actionProps: MessageActionProps;
};

export function AskBlock(props: AskBlockProps) {
  return props.ask.questions ? (
    <QuestionSteps {...props} questions={props.ask.questions} />
  ) : (
    <PlainAskBlock {...props} />
  );
}

/** Several questions on one card: one at a time, then all their answers together. */
function QuestionSteps({ questions, ...props }: AskBlockProps & { questions: AskQuestion[] }) {
  const { ask, messageId, userId, canAnswer, onAnswer, actionProps } = props;
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const [scope] = useState(() =>
    messageId && userId
      ? {
          apiBase: currentApiBase(),
          userId,
          threadKey: `ask:${messageId}`,
        }
      : undefined,
  );
  const card = useQuestionCard(
    ask,
    questions,
    {
      read: () => (scope ? readComposerDraft(scope).text : ""),
      write: (draft) => {
        if (scope) void writeComposerDraft(scope, draft, []);
      },
    },
    onAnswer,
  );
  const { answers, question } = card;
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
        <AskDetail ask={ask} />
      </ThreadCard>
    );
  // Closed or answered by typing, it is the plain card with every question in its text.
  if (ask.status === "answered" || !canAnswer) return <PlainAskBlock {...props} />;
  return (
    <ThreadCard sizing="thread" surface="card" gap={8}>
      <Text style={[typeScale.caption, { color: tokens.mutedForeground }]}>
        {t`${ph({ picked: card.step + 1 })} of ${ph({ total: questions.length })}`}
      </Text>
      <Text {...actionProps} style={[typeScale.cardTitle, { color: tokens.foreground }]}>
        {plainAskTitle(question.text)}
      </Text>
      <AskDetail ask={ask} />
      <AskActions
        key={card.turn}
        actions={question.actions}
        multiple={question.multiple}
        approval={false}
        accessibilityActions={actionProps.accessibilityActions}
        onAccessibilityAction={actionProps.onAccessibilityAction}
        onAnswer={card.answer}
        step={card}
      />
    </ThreadCard>
  );
}

function AskDetail({ ask, muted }: { ask: AskBlockProps["ask"]; muted?: boolean }) {
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  if (!ask.detail) return null;
  return askDetailIsMarkdown(ask) ? (
    <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
      {ask.detail}
    </ChatMarkdown>
  ) : (
    <Text
      style={
        muted
          ? [typeScale.secondary, { color: tokens.mutedForeground }]
          : [typeScale.body, { color: tokens.foreground }]
      }
    >
      {ask.detail}
    </Text>
  );
}

function PlainAskBlock({
  ask,
  canAnswer,
  closed,
  answerIsSeparate,
  canDismiss,
  onAnswer,
  onDismiss,
  actionProps,
}: AskBlockProps) {
  const tokens = useMobileTokens();
  const { t } = useLingui();
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const sheetSession = useRef(0);
  const session = sheetSession.current;
  const [saved, setSaved] = useState(false);
  const [sentOnce, setSentOnce] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const answered = saved || dismissed || ask.status === "answered";
  const answeredQuestion = answered && isQuestionAskBlock(ask);
  const secretInput = isSecretAskBlock(ask);
  const loginInput = secretInput && ask.credential?.auth.type === "login";
  const itemType = secretInput ? ask.credential?.auth.type : undefined;
  const sheetInput = itemType === "login" || itemType === "card" || itemType === "contact";
  // A login, credential or code is for the run's user, so only they can fill one in; others see
  // the card without fields or buttons.
  const ownerOnly = secretInput && Boolean(ask.credential || ask.oneTimeCode) && !canDismiss;
  const destination = ask.credential
    ? secretDestinationLabel(ask.credential)
    : ask.oneTimeCode &&
      t`Only enter a code ${ph({ host: siteHost(ask.oneTimeCode.origin) })} sent you.`;
  const incomplete = ask.oneTimeCode
    ? !normalizeOneTimeCode(answer)
    : secretInput
      ? answer.length === 0
      : !answer.trim();
  const secretLabel =
    ask.purpose === "password" ? t`Password` : ask.purpose === "api_key" ? t`API key` : t`Code`;
  const submitLabel = ask.oneTimeCode ? t`Continue` : secretInput ? t`Save` : t`Send answer`;

  async function dismiss() {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    setAnswer("");
    try {
      await onDismiss();
      setDismissed(true);
    } catch {
      setError(t`Could not send answer`);
    } finally {
      setSubmitting(false);
    }
  }

  async function submit() {
    if (submitting) return;
    if (incomplete) return;
    const submitValue = secretInput ? answer : answer.trim();
    setSubmitting(true);
    setError(null);
    if (secretInput) setAnswer("");
    try {
      await onAnswer(submitValue);
      if (secretInput) setSaved(true);
    } catch (cause) {
      setError(
        secretInput
          ? secretAnswerErrorText(cause, t`Could not send answer`)
          : errorText(cause, t`Could not send answer`),
      );
    } finally {
      setSubmitting(false);
    }
  }

  const answeredLabel =
    dismissed || ask.dismissed
      ? t`Dismissed`
      : sentOnce || ask.remembered === false || ask.oneTimeCode
        ? t`Sent`
        : t`Saved`;

  if (sheetInput && itemType && ask.credential) {
    const symbol = vaultKindSymbol(vaultKind(itemType));
    const title = plainAskTitle(ask.text);
    const openSheet = () => {
      sheetSession.current += 1;
      setSheetOpen(true);
    };
    const closeSheet = () => {
      if (session === sheetSession.current) setSheetOpen(false);
    };
    // Turned down from inside the sheet, which shows its own failure.
    const dismissFromSheet = canDismiss
      ? async () => {
          await onDismiss();
          setDismissed(true);
        }
      : undefined;
    return (
      <View style={[askRowStyles.card, { backgroundColor: tokens.card }]}>
        <View style={askRowStyles.row}>
          <VaultTile
            origin={itemType === "login" ? ask.credential.origin : undefined}
            style={[askRowStyles.tile, { backgroundColor: tokens.muted }]}
          >
            <NativeSymbol ios={symbol.ios} android={symbol.android as never} size={17} />
          </VaultTile>
          <View style={askRowStyles.text}>
            <Text {...actionProps} style={{ color: tokens.foreground, ...typeScale.cardTitle }}>
              {title}
            </Text>
            {destination ? (
              <Text style={{ color: tokens.mutedForeground, ...typeScale.secondary }}>
                {destination}
              </Text>
            ) : null}
          </View>
        </View>
        {answered ? (
          <View style={askRowStyles.done}>
            {dismissed || ask.dismissed ? null : (
              <NativeSymbol
                ios="checkmark"
                android="checkmark"
                size={14}
                color={tokens.mutedForeground}
              />
            )}
            <Text
              style={{
                color: tokens.mutedForeground,
                ...typeScale.secondary,
                fontWeight: fontWeight.medium,
              }}
            >
              {answeredLabel}
            </Text>
          </View>
        ) : canAnswer && !ownerOnly ? (
          <NativeActionButton
            label={t`Continue`}
            disabled={submitting}
            fill={false}
            style={askRowStyles.action}
            onPress={openSheet}
          />
        ) : null}
        {!answered && !canAnswer ? (
          <Text style={{ color: tokens.mutedForeground, ...typeScale.caption }}>
            {t`Waiting for this bot’s response.`}
          </Text>
        ) : null}
        {error ? (
          <Text style={{ color: tokens.destructive, ...typeScale.caption }}>{error}</Text>
        ) : null}
        {sheetOpen && loginInput ? (
          <SecretAskSheet
            title={title}
            destination={secretDestinationLabel(ask.credential)}
            replacedSite={ask.replaces?.origin}
            // Once any save is accepted, or the viewer is no longer the run's user, the open sheet
            // clears its own fields, then closes itself.
            pending={canAnswer && !answered && !ownerOnly}
            onClose={closeSheet}
            loginFields={ask.loginFields}
            onDismiss={dismissFromSheet}
            onSave={async (fields, remember) => {
              if (remember) await onAnswer("", fields);
              else await onAnswer("", fields, false);
              setSentOnce(!remember);
              setSaved(true);
              closeSheet();
            }}
          />
        ) : null}
        {sheetOpen && (itemType === "card" || itemType === "contact") && !answered ? (
          <VaultItemEditor
            kind={itemType}
            ask
            title={title}
            onClose={closeSheet}
            onDismiss={dismissFromSheet}
            onSave={async ({ value }) => {
              if (value === undefined) throw new Error("No value");
              await onAnswer(value);
              setSaved(true);
            }}
          />
        ) : null}
      </View>
    );
  }

  return (
    <ThreadCard sizing={secretInput ? "fill" : "thread"} surface="card" gap={10}>
      <Text
        {...actionProps}
        style={{
          color: answeredQuestion ? tokens.mutedForeground : tokens.foreground,
          ...typeScale.cardTitle,
        }}
      >
        {plainAskTitle(ask.text)}
      </Text>
      {secretInput && destination ? (
        <Text style={{ color: tokens.mutedForeground, ...typeScale.secondary }}>{destination}</Text>
      ) : null}
      {secretInput && ask.sharedBrowser && !ownerOnly && !answered ? (
        <Text style={{ color: tokens.mutedForeground, ...typeScale.secondary }}>
          {t`The bot's browser stays signed in for everyone in this space`}
        </Text>
      ) : null}
      {secretInput && ask.replaces && !ownerOnly && !answered ? (
        <Text style={{ color: tokens.mutedForeground, ...typeScale.secondary }}>
          {t`Replaces the login saved for ${ph({ site: ask.replaces.origin })}`}
        </Text>
      ) : null}
      {!secretInput || ask.oneTimeCode ? <AskDetail ask={ask} muted /> : null}
      {answerIsSeparate ? null : answered ? (
        <Text
          style={{
            // Dismissed reads like a declined approval, not a success.
            color:
              answeredQuestion || dismissed || ask.dismissed
                ? tokens.mutedForeground
                : tokens.success,
            ...typeScale.secondary,
            fontWeight: fontWeight.medium,
            ...(secretInput ? { marginTop: 12 } : null),
          }}
        >
          {secretInput ? answeredLabel : t`Answered: ${ph({ answer: ask.answer ?? t`Done` })}`}
        </Text>
      ) : ask.questions && closed ? (
        <Text style={[typeScale.caption, { color: tokens.mutedForeground }]}>
          {t`No longer active`}
        </Text>
      ) : !secretInput ? null : canAnswer && ownerOnly ? null : canAnswer ? (
        <>
          <TextInput
            accessibilityLabel={secretInput ? secretLabel : t`Type your answer`}
            value={answer}
            onChangeText={setAnswer}
            placeholder={secretInput ? secretLabel : t`Type your answer`}
            placeholderTextColor={tokens.faintForeground}
            secureTextEntry={secretInput}
            autoComplete="off"
            {...(secretInput ? secretFieldTraits(ask.purpose, ask.credential) : {})}
            autoCorrect={secretInput ? false : undefined}
            autoCapitalize={secretInput ? "none" : "sentences"}
            editable={!submitting}
            onSubmitEditing={() => void submit()}
            style={[
              askInputStyles.field,
              secretInput ? { alignSelf: "stretch" } : undefined,
              { borderColor: tokens.border, color: tokens.foreground },
            ]}
          />
          <View style={askInputStyles.buttons}>
            {secretInput && canDismiss ? (
              <NativeActionButton
                label={t`Dismiss`}
                disabled={submitting}
                fill={false}
                prominence="quiet"
                onPress={() => void dismiss()}
                style={{ alignSelf: "center" }}
              />
            ) : null}
            <NativeActionButton
              label={submitLabel}
              disabled={incomplete}
              busy={submitting}
              fill={false}
              onPress={() => void submit()}
            />
          </View>
        </>
      ) : (
        <Text style={{ color: tokens.mutedForeground, ...typeScale.caption }}>
          {t`Waiting for this bot’s response.`}
        </Text>
      )}
      {error ? (
        <Text style={{ color: tokens.destructive, ...typeScale.caption }}>{error}</Text>
      ) : null}
    </ThreadCard>
  );
}

const askRowStyles = StyleSheet.create({
  card: { width: "100%", borderRadius: 18, paddingHorizontal: 14, paddingVertical: 12, gap: 8 },
  row: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  tile: { width: 34, height: 34, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  text: { flex: 1, gap: 2 },
  done: { alignSelf: "flex-end", flexDirection: "row", alignItems: "center", gap: 4 },
  action: { alignSelf: "flex-end" },
});

const askInputStyles = StyleSheet.create({
  field: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  // Wraps at large text sizes so neither button is pushed off the card.
  buttons: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: 12,
  },
});
