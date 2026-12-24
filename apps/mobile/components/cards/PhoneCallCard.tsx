import { useLingui } from "@lingui/react/macro";
import { useSecondsSince } from "@rakazo/chat-ui/hooks";
import { PHONE_CALL_SAY_MAX_CHARS, PHONE_NUMBER_MAX_CHARS } from "@rakazo/contracts";
import { displayPhoneNumber } from "@rakazo/core";
import type { PhoneCallBlock } from "@rakazo/i18n/phone-call";
import {
  phoneCallCanTakeOver,
  phoneCallLive,
  phoneCallSpeaker,
  phoneCallStatusLine,
  phoneCallTakenOver,
} from "@rakazo/i18n/phone-call";
import { typeScale } from "@rakazo/ui-tokens";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { errorText } from "../../lib/api/user-error";
import { native, useMobileTokens } from "../../lib/native/native";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { useTextEditDialog } from "../bots/profile-edit-dialog";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { ThreadCard } from "./ThreadCard";

/** A phone call the bot placed for the user, from dialing to its outcome. */
export function PhoneCallCard({ block }: { block: PhoneCallBlock }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const readOnly = useThreadReadOnly();
  const live = phoneCallLive(block);
  const seconds = useSecondsSince(
    block.takeover === "joined" ? "joined" : block.status,
    block.status === "connected" || block.status === "on_hold",
  );
  const [open, setOpen] = useState(false);
  const end = useSave({
    save: (_, send) => send("phoneCalls/end", { callId: block.callId }),
    // The card turns ended from the thread, so the action stays busy until then.
    closesScreen: true,
    onFailed: (error) => Alert.alert(t`Could not end the call`, errorText(error)),
  });
  const takeOver = useSave({
    save: (phone: string, send) => send("phoneCalls/takeOver", { callId: block.callId, phone }),
    onFailed: (error) => Alert.alert(t`Could not take over the call`, errorText(error)),
  });
  const askPhone = useTextEditDialog(t`Your phone number`, PHONE_NUMBER_MAX_CHARS, t`Take over`);
  const question = live && !phoneCallTakenOver(block) ? block.question?.trim() : undefined;
  function confirmEnd() {
    Alert.alert(t`End this call?`, undefined, [
      { text: t`Cancel`, style: "cancel" },
      { text: t`End call`, style: "destructive", onPress: () => end.run() },
    ]);
  }
  return (
    <ThreadCard testID="phone-call-card" sizing="fill" gap={8}>
      <View style={styles.header}>
        <NativeSymbol
          ios={live ? "phone.arrow.up.right" : "phone.down"}
          android="call-outline"
          size={16}
          color={live ? tokens.success : tokens.mutedForeground}
        />
        <View style={styles.heading}>
          <Text numberOfLines={1} style={[styles.title, { color: tokens.foreground }]}>
            {t`Call to ${block.toLabel}`}
          </Text>
          <View style={styles.subline}>
            <Text style={[styles.status, { color: tokens.mutedForeground }]}>
              {displayPhoneNumber(block.to)}
            </Text>
            <Text numberOfLines={1} style={[styles.status, { color: tokens.mutedForeground }]}>
              {phoneCallStatusLine(block, seconds)}
            </Text>
          </View>
        </View>
      </View>
      <Text numberOfLines={2} style={[styles.secondary, { color: tokens.mutedForeground }]}>
        {block.goal}
      </Text>
      {question ? (
        <View style={[styles.question, { backgroundColor: native.fillPressed }]}>
          <Text style={[styles.questionLabel, { color: tokens.foreground }]}>
            {t`The caller needs:`}
          </Text>
          <Text style={[styles.body, { color: tokens.foreground }]}>{question}</Text>
        </View>
      ) : null}
      {live && block.takeover === "missed" ? (
        <Text style={[styles.secondary, { color: tokens.mutedForeground }]}>
          {t`You did not join, so the AI is still on the call.`}
        </Text>
      ) : null}
      {live && !readOnly && !phoneCallTakenOver(block) ? (
        <PhoneCallSay callId={block.callId} />
      ) : null}
      {!live && block.outcome ? (
        // The far end's words, summarized: plain text, never markup.
        <Text style={[styles.body, { color: tokens.foreground }]}>{block.outcome}</Text>
      ) : null}
      {block.lines > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen((wasOpen) => !wasOpen)}
          style={styles.toggle}
        >
          <Text style={[styles.secondary, { color: tokens.mutedForeground }]}>
            {open ? t`Hide transcript` : t`Show transcript`}
          </Text>
          <NativeSymbol
            ios={open ? "chevron.up" : "chevron.down"}
            android={open ? "chevron-up" : "chevron-down"}
            size={14}
            color={tokens.mutedForeground}
          />
        </Pressable>
      ) : null}
      {open && block.lines > 0 ? <PhoneCallTranscript block={block} /> : null}
      {live && !readOnly ? (
        <View style={styles.actions}>
          {phoneCallCanTakeOver(block) ? (
            <NativeActionButton
              label={t`Take over`}
              prominence="secondary"
              size="compact"
              fill={false}
              busy={takeOver.pending}
              onPress={() =>
                askPhone.ask("", (phone) => {
                  if (phone) takeOver.run(phone);
                })
              }
            />
          ) : null}
          <NativeActionButton
            label={t`End call`}
            size="compact"
            fill={false}
            busy={end.pending}
            onPress={confirmEnd}
          />
        </View>
      ) : null}
      {askPhone.dialog}
    </ThreadCard>
  );
}

/** A message to the AI on the call; it lands in the transcript as the user's line. */
function PhoneCallSay({ callId }: { callId: string }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const [text, setText] = useState("");
  const say = useSave({
    save: (message: string, send) => send("phoneCalls/say", { callId, text: message }),
    onSaved: () => setText(""),
    onFailed: (error) => Alert.alert(t`Could not send the message`, errorText(error)),
  });
  const message = text.trim();
  function submit() {
    if (message) say.run(message);
  }
  return (
    <View style={styles.say}>
      <TextInput
        value={text}
        onChangeText={setText}
        placeholder={t`Message the AI on the call`}
        accessibilityLabel={t`Message the AI on the call`}
        placeholderTextColor={tokens.mutedForeground}
        maxLength={PHONE_CALL_SAY_MAX_CHARS}
        editable={!say.pending}
        returnKeyType="send"
        submitBehavior="submit"
        onSubmitEditing={submit}
        style={[styles.sayInput, { backgroundColor: native.fillPressed, color: tokens.foreground }]}
      />
      <NativeActionButton
        accessibilityLabel={t`Send`}
        icon={{ ios: "arrow.up", android: "arrow-up" }}
        prominence="secondary"
        size="compact"
        fill={false}
        busy={say.pending}
        disabled={!message}
        onPress={submit}
      />
    </View>
  );
}

/** Read when opened, and again whenever the card's line count changes. */
function PhoneCallTranscript({ block }: { block: PhoneCallBlock }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const transcript = useScreenQuery({
    ...rpcQuery("phoneCalls/transcript", { callId: block.callId }),
    gcTime: 0,
  });
  const { refetch } = transcript;
  useEffect(() => {
    // A newer count replaces a read in flight, so the last lines always show.
    void refetch();
  }, [block.lines, refetch]);
  if (transcript.error) {
    return (
      <Text style={[styles.secondary, { color: tokens.mutedForeground }]}>
        {errorText(transcript.error, t`Could not load transcript`)}
      </Text>
    );
  }
  if (!transcript.data) return <ActivityIndicator style={styles.loading} />;
  return (
    <ScrollView
      style={styles.transcriptScroll}
      contentContainerStyle={styles.transcript}
      nestedScrollEnabled
    >
      {transcript.data.lines.map((line, index) =>
        line.speaker === "note" ? (
          <Text key={index} style={[styles.secondary, { color: tokens.mutedForeground }]}>
            {line.text}
          </Text>
        ) : (
          <Text key={index} style={[styles.secondary, { color: tokens.foreground }]}>
            <Text style={styles.speaker}>{phoneCallSpeaker(line.speaker, block.toLabel)}</Text>{" "}
            {line.text}
          </Text>
        ),
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", gap: 10 },
  heading: { flex: 1, minWidth: 0 },
  subline: { flexDirection: "row", gap: 8 },
  title: typeScale.cardTitle,
  status: { ...typeScale.caption, fontVariant: ["tabular-nums"] },
  secondary: { ...typeScale.secondary, writingDirection: "auto" },
  body: { ...typeScale.body, writingDirection: "auto" },
  question: { borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, gap: 2 },
  questionLabel: { ...typeScale.body, fontWeight: "600" },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
  say: { flexDirection: "row", alignItems: "center", gap: 8 },
  sayInput: {
    flex: 1,
    ...typeScale.body,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    writingDirection: "auto",
  },
  toggle: { flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start" },
  transcriptScroll: { maxHeight: 320 },
  transcript: { gap: 6 },
  speaker: { fontWeight: "600" },
  loading: { alignSelf: "flex-start" },
});
