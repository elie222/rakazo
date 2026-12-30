import { useLingui } from "@lingui/react/macro";
import type { ToolAnswer } from "@rakazo/chat-ui/tool-question";
import { useToolQuestion } from "@rakazo/chat-ui/tool-question";
import type { MessageBlock, ToolQuestionDraft, ToolQuestionField } from "@rakazo/contracts";
import { toolApprovalText } from "@rakazo/contracts";
import { toolApprovalLabel, toolApprovalSource } from "@rakazo/i18n/approval-action";
import { fontWeight, typeScale } from "@rakazo/ui-tokens";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { useMobileTokens } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSwitch } from "../native/native-switch";
import { MenuPicker } from "../ui/menu-picker";
import { ThreadCard, ThreadCardActions } from "./ThreadCard";

type ToolQuestionBlock = Extract<MessageBlock, { kind: "tool_question" }>;

const styles = StyleSheet.create({
  field: { gap: 4 },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  input: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  picker: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
  },
});

const KEYBOARDS = {
  email: "email-address",
  uri: "url",
  date: "default",
  "date-time": "default",
} as const;

function QuestionField({
  field,
  value,
  disabled,
  onChange,
}: {
  field: ToolQuestionField;
  value: ToolQuestionDraft[string];
  disabled: boolean;
  onChange: (value: ToolQuestionDraft[string]) => void;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const label = (
    <Text style={[typeScale.secondary, { color: tokens.foreground }]}>{field.label}</Text>
  );
  const description = field.description ? (
    <Text style={[typeScale.caption, { color: tokens.mutedForeground }]}>{field.description}</Text>
  ) : null;
  if (field.type === "boolean")
    return (
      <View style={styles.field}>
        <View style={styles.row}>
          <View style={{ flex: 1 }}>{label}</View>
          <NativeSwitch
            accessibilityLabel={field.label}
            value={value === true}
            disabled={disabled}
            onValueChange={onChange}
          />
        </View>
        {description}
      </View>
    );
  if (field.type === "choice")
    return (
      <View style={styles.field}>
        {label}
        <View style={[styles.picker, { borderColor: tokens.border }]}>
          <MenuPicker
            label={field.label}
            showLabel={false}
            plain
            // The native menu shows its first entry when nothing is chosen, so an optional choice
            // offers "None" first rather than looking picked.
            choices={[
              ...(field.required ? [] : [{ key: "", label: t`None` }]),
              ...field.options.map((option) => ({ key: option.value, label: option.label })),
            ]}
            value={typeof value === "string" ? value : ""}
            disabled={disabled}
            onChange={onChange}
          />
        </View>
        {description}
      </View>
    );
  return (
    <View style={styles.field}>
      {label}
      <TextInput
        accessibilityLabel={field.label}
        value={value === undefined ? "" : String(value)}
        editable={!disabled}
        autoCapitalize={field.type === "text" && !field.format ? "sentences" : "none"}
        keyboardType={
          field.type === "number"
            ? // The number pads have no minus key on iOS.
              field.minimum === undefined || field.minimum < 0
              ? "numbers-and-punctuation"
              : field.integer
                ? "number-pad"
                : "decimal-pad"
            : field.format
              ? KEYBOARDS[field.format]
              : "default"
        }
        maxLength={field.type === "text" ? field.maxLength : undefined}
        onChangeText={onChange}
        style={[styles.input, { borderColor: tokens.border, color: tokens.foreground }]}
      />
      {description}
    </View>
  );
}

/**
 * A question a tool's server asked while its call waits. Every word of it is the server's, shown
 * as inert text, including the emphasized parts of approval prompts.
 */
export function ToolQuestionCard({
  block,
  messageId,
  target,
  canAnswer,
  onDone,
}: {
  block: ToolQuestionBlock;
  messageId: string;
  target: MobileArtifactTarget;
  canAnswer: boolean;
  onDone?: () => void | Promise<void>;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const readOnly = useThreadReadOnly();
  const { question } = block;
  const answer = useSave({
    save: (input: ToolAnswer, send) =>
      send("threads/answerToolQuestion", { ...target, messageId, ...input }),
    onSaved: () => {
      void onDone?.();
    },
  });
  const { approval, receipt, status, accept, decline, fieldProps } = useToolQuestion(block, answer);
  const open = status === "pending" && canAnswer && !readOnly;
  return (
    <ThreadCard testID="tool-question-card" gap={10}>
      <Text style={[typeScale.caption, { color: tokens.mutedForeground }]}>
        {approval ? toolApprovalSource(question.source, question.requestedBy) : question.source}
      </Text>
      <Text style={[typeScale.body, { color: tokens.foreground }]}>
        {approval
          ? toolApprovalText(question.message).map((part, i) =>
              part.strong ? (
                <Text key={i} style={{ fontWeight: fontWeight.semibold }}>
                  {part.text}
                </Text>
              ) : (
                part.text
              ),
            )
          : question.message}
      </Text>
      {open ? (
        <>
          {approval ? (
            <>
              {approval.label || approval.description ? (
                <Text style={[typeScale.secondary, { color: tokens.mutedForeground }]}>
                  {approval.label}
                  {approval.description ? `\n${approval.description}` : null}
                </Text>
              ) : null}
              {approval.actions.map((option) => (
                <NativeActionButton
                  key={option.value}
                  label={toolApprovalLabel(option.value)}
                  fill
                  prominence={option.primary ? "primary" : "secondary"}
                  disabled={answer.pending}
                  busy={answer.pending && answer.input?.values?.approval_choice === option.value}
                  onPress={() => accept(option.values)}
                />
              ))}
            </>
          ) : (
            <>
              {question.fields.map((field) => (
                <QuestionField key={field.name} {...fieldProps(field)} />
              ))}
              <ThreadCardActions>
                <NativeActionButton
                  label={t`Accept`}
                  fill={false}
                  busy={answer.pending && answer.input?.action === "accept"}
                  disabled={answer.pending}
                  onPress={() => accept()}
                />
                <NativeActionButton
                  label={t`Decline`}
                  prominence="secondary"
                  disabled={answer.pending}
                  onPress={decline}
                />
              </ThreadCardActions>
            </>
          )}
          {answer.error ? (
            <Text
              accessibilityRole="alert"
              style={[typeScale.caption, { color: tokens.destructive }]}
            >
              {errorText(answer.error, t`Could not submit this answer`)}
            </Text>
          ) : null}
        </>
      ) : status === "pending" ? null : (
        <Text
          style={[
            typeScale.secondary,
            {
              color: receipt === "approved" ? tokens.success : tokens.mutedForeground,
              fontWeight: fontWeight.medium,
            },
          ]}
        >
          {receipt === "approved"
            ? t`Approved`
            : receipt === "answered"
              ? t`Answered`
              : receipt === "declined"
                ? t`Declined`
                : t`Expired`}
        </Text>
      )}
    </ThreadCard>
  );
}
