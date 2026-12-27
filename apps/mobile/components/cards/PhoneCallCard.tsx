import { useLingui } from "@lingui/react/macro";
import { useSecondsSince } from "@rakazo/chat-ui/hooks";
import { PHONE_CALL_SAY_MAX_CHARS, PHONE_NUMBER_MAX_CHARS } from "@rakazo/contracts";
import { displayPhoneNumber } from "@rakazo/core";
import type { PhoneCallBlock } from "@rakazo/i18n/phone-call";
import {
  phoneCallLive,
  phoneCallSpeaker,
  phoneCallTakenOver,
  phoneCallView,
} from "@rakazo/i18n/phone-call";
import { typeScale } from "@rakazo/ui-tokens";
import { useContext, useEffect, useRef, useState } from "react";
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
import { ThreadViewerContext, useThreadReadOnly } from "../../lib/thread/thread-read-only";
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
  const { controls, transcript, canTakeOver, missed, question, status } = phoneCallView(
    block,
    useContext(ThreadViewerContext),
    seconds,
  );
  const ringing = block.takeover === "ringing";
  const available = canTakeOver && !readOnly;
  const canAskAgain = useRef(available);
  const [open, setOpen] = useState(false);
  const end = useSave({
    save: (_, send) => send("phoneCalls/end", { callId: block.callId }),
    // The card turns ended from the thread, so the action stays busy until then.
    closesScreen: true,
    onFailed: (error) => Alert.alert(t`Could not end the call`, errorText(error)),
  });
  const takeOver = useSave({
    save: (phone: string, send) =>
      // The server waits up to 16 seconds for the phone network.
      send("phoneCalls/takeOver", { callId: block.callId, phone }, { timeoutMs: 20_000 }),
    onFailed: (error, phone) => {
      const title = t`Could not take over the call`;
      if (canAskAgain.current) askPhone(phone, errorText(error, title));
      else Alert.alert(title, errorText(error));
    },
  });
  useEffect(() => {
    // A refused ring can still show on the card when the refusal arrives.
    const ownRing = canAskAgain.current && ringing && takeOver.pending;
    canAskAgain.current = available || ownRing;
  }, [available, ringing, takeOver.pending]);
  const phoneDialog = useTextEditDialog(
    t`Your US or Canadian phone number`,
    PHONE_NUMBER_MAX_CHARS,
    t`Take over`,
    {
      keyboardType: "phone-pad",
      autoComplete: "tel",
      required: true,
      available,
    },
  );
  function askPhone(phone: string, message: string) {
    phoneDialog.ask(phone, takeOver.run, message);
  }
  const stopRinging = useSave({
    save: (_, send) =>
      send("phoneCalls/stopRinging", { callId: block.callId }, { timeoutMs: 20_000 }),
    onFailed: (error) => Alert.alert(t`Could not stop ringing`, errorText(error)),
  });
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
              {status}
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
      {missed ? (
        <Text style={[styles.secondary, { color: tokens.mutedForeground }]}>{missed}</Text>
      ) : null}
      {controls && !readOnly ? (
        <PhoneCallSay callId={block.callId} hidden={phoneCallTakenOver(block)} />
      ) : null}
      {!live && block.outcome ? (
        // The far end's words, summarized: plain text, never markup.
        <Text style={[styles.body, { color: tokens.foreground }]}>{block.outcome}</Text>
      ) : null}
      {transcript ? (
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
      {open && transcript ? <PhoneCallTranscript block={block} /> : null}
      {controls && !readOnly ? (
        <View style={styles.actions}>
          {ringing || canTakeOver ? (
            <NativeActionButton
              label={ringing ? t`Stop ringing` : t`Take over`}
              prominence="secondary"
              size="compact"
              fill={false}
              // A ring can be stopped once the phone network has it, and until Stop is answered
              // it could still end a new ring.
              busy={takeOver.pending || stopRinging.pending}
              onPress={() =>
                ringing
                  ? stopRinging.run()
                  : askPhone(
                      "",
                      t`Your phone rings. Answer and press 1 to join in place of the AI.`,
                    )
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
      {phoneDialog.dialog}
    </ThreadCard>
  );
}

/**
 * A message to the AI on the call; it lands in the transcript as the user's line. `hidden` keeps
 * what was typed for when the AI is back.
 */
function PhoneCallSay({ callId, hidden }: { callId: string; hidden: boolean }) {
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
  if (hidden) return null;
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
