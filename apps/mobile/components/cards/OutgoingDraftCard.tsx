import { useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import {
  OutgoingDraftValues,
  outgoingDraftAnswer,
  outgoingDraftPresentation,
} from "@rakazo/contracts";
import { typeScale } from "@rakazo/ui-tokens";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { useMobileTokens } from "../../lib/native/native";
import { openExternalUrl } from "../../lib/platform/open-url";
import { useSave } from "../../lib/query/query";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { ThreadCard, ThreadCardActions } from "./ThreadCard";

export function OutgoingDraftCard({
  block,
  messageId,
  runId,
  target,
  canAnswer,
}: {
  block: Extract<MessageBlock, { kind: "ask" }>;
  messageId: string;
  runId?: string | null;
  target: MobileArtifactTarget;
  canAnswer: boolean;
}) {
  const draft = block.outgoingDraft!;
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const readOnly = useThreadReadOnly();
  const [values, setValues] = useState(draft.values);
  const answer = useSave({
    save: (input: { runId: string; answer: string }, send) =>
      send("threads/answer", { ...target, messageId, ...input }),
  });
  const { status, shown, isEmail, isPost, isReply } = outgoingDraftPresentation(
    block,
    draft.values,
    values,
    canAnswer && Boolean(runId) && !readOnly,
    !answer.pending && !answer.error ? answer.input?.answer : undefined,
  );
  const open = status === "pending";
  const toLabel = t`To`;
  const caption = [typeScale.caption, { color: tokens.mutedForeground }];
  const body = [typeScale.body, { color: tokens.foreground }];
  const subjectStyle = [typeScale.headline, { color: tokens.foreground }];
  const editable = Boolean(open && !answer.pending);
  const replyLink = isPost ? draft.replyLink : undefined;

  return (
    <ThreadCard surface="fill" gap={10}>
      <View style={styles.header}>
        <NativeSymbol
          ios={isEmail ? "envelope" : isPost ? "globe" : "bubble.left"}
          android={isEmail ? "mail-outline" : isPost ? "globe-outline" : "chatbubble-outline"}
          size={15}
          color={tokens.mutedForeground}
        />
        <Text style={[caption, styles.headerLabel]}>
          {isReply ? t`${draft.source} reply` : t`${draft.source} draft`}
        </Text>
        {replyLink ? (
          <Pressable
            accessibilityRole="link"
            onPress={() => void openExternalUrl(replyLink)}
            hitSlop={8}
            style={({ pressed }) => [styles.replyLink, pressed && styles.pressed]}
          >
            <Text style={caption}>{t`View post`}</Text>
            <NativeSymbol
              ios="arrow.up.right"
              android="open-outline"
              size={12}
              color={tokens.mutedForeground}
            />
          </Pressable>
        ) : null}
      </View>
      {open && block.detail ? (
        <Text
          style={[styles.warning, { borderStartColor: tokens.warning, color: tokens.foreground }]}
        >
          {block.detail}
        </Text>
      ) : null}
      {shown.kind === "email" ? (
        open && values.kind === "email" ? (
          <TextInput
            accessibilityLabel={t`Subject`}
            placeholder={t`Subject`}
            placeholderTextColor={tokens.mutedForeground}
            value={values.subject}
            onChangeText={(subject) => setValues({ ...values, subject })}
            style={[styles.input, ...subjectStyle]}
            editable={editable}
          />
        ) : shown.subject ? (
          <Text style={subjectStyle}>{shown.subject}</Text>
        ) : null
      ) : null}
      {shown.kind === "post" || values.kind === "post" ? null : (
        <View style={[styles.recipient, { borderBottomColor: tokens.border }]}>
          <Text style={caption}>{toLabel}</Text>
          {open ? (
            <TextInput
              accessibilityLabel={toLabel}
              keyboardType={isEmail ? "email-address" : "default"}
              autoCapitalize="none"
              autoCorrect={false}
              multiline
              value={values.to}
              onChangeText={(to) => setValues({ ...values, to })}
              style={[styles.input, styles.recipientValue, ...body]}
              editable={editable}
            />
          ) : (
            <Text style={[styles.recipientValue, ...body]}>{shown.to}</Text>
          )}
        </View>
      )}
      {open ? (
        <TextInput
          accessibilityLabel={t`Message`}
          placeholder={t`Message`}
          placeholderTextColor={tokens.mutedForeground}
          value={values.body}
          onChangeText={(body) => setValues({ ...values, body })}
          style={[styles.input, isPost ? styles.postMessage : styles.emailMessage, ...body]}
          editable={editable}
          multiline
        />
      ) : (
        <Text style={body}>{shown.body}</Text>
      )}
      {open && runId ? (
        <ThreadCardActions>
          <NativeActionButton
            label={isPost ? t`Post` : t`Send`}
            busy={answer.pending && answer.input?.answer !== "deny"}
            disabled={answer.pending || !OutgoingDraftValues.safeParse(values).success}
            onPress={() => answer.run({ runId, answer: outgoingDraftAnswer(values) })}
          />
          <NativeActionButton
            label={t`Discard`}
            prominence="secondary"
            disabled={answer.pending}
            onPress={() => answer.run({ runId, answer: "deny" })}
          />
        </ThreadCardActions>
      ) : (
        <Text style={caption}>
          {status === "superseded"
            ? t`Closed by a new message`
            : status === "expired"
              ? t`Expired`
              : status === "discarded"
                ? t`Discarded`
                : status === "approved"
                  ? t`Approved`
                  : t`No longer active`}
        </Text>
      )}
      {answer.error ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
          {errorText(answer.error, t`Couldn’t submit the draft`)}
        </Text>
      ) : null}
    </ThreadCard>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", gap: 6 },
  headerLabel: { fontWeight: "500" },
  replyLink: { marginStart: "auto", flexDirection: "row", alignItems: "center", gap: 3 },
  pressed: { opacity: 0.6 },
  warning: { ...typeScale.secondary, borderStartWidth: 2, paddingStart: 10 },
  input: { padding: 0 },
  recipient: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: 10,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  recipientValue: { flex: 1 },
  emailMessage: { minHeight: 72, textAlignVertical: "top" },
  postMessage: { minHeight: 24, textAlignVertical: "top" },
});
