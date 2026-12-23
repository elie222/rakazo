import { useLingui } from "@lingui/react/macro";
import { FEEDBACK_DESCRIPTION_MAX_LENGTH } from "@rakazo/contracts";
import { useRouter } from "expo-router";
import { useContext, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, StyleSheet, Text, TextInput } from "react-native";
import { NativeActionButton } from "../../../components/native/native-action-button";
import { NativeSegmentedControl } from "../../../components/native/native-segmented-control";
import { SettingsGroup } from "../../../components/settings/settings-group";
import { SettingsScreen } from "../../../components/settings/settings-screen";
import { errorText } from "../../../lib/api/user-error";
import { mobileTokens } from "../../../lib/appearance/appearance";
import { CallKeyboardContext } from "../../../lib/calls/call-keyboard-context";
import { announceToScreenReader } from "../../../lib/native/announce";
import { useMobileTokens, useThemedStyles } from "../../../lib/native/native";
import { useSave } from "../../../lib/query/query";
import { ACCOUNT_SETTINGS } from "../../../lib/query/settings-target";

type FeedbackKind = "feedback" | "bug";

export default function Feedback() {
  const call = useContext(CallKeyboardContext);
  const router = useRouter();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const styles = useThemedStyles(createStyles);
  const [kind, setKind] = useState<FeedbackKind>("feedback");
  const [description, setDescription] = useState("");
  const submit = useSave({
    target: ACCOUNT_SETTINGS,
    save: (payload: { kind: FeedbackKind; description: string }, send) =>
      send("feedback/submit", payload),
    onSaved: () => {
      setDescription("");
      setKind("feedback");
      announceToScreenReader(t`Thanks for your feedback`);
      Alert.alert(t`Thanks for your feedback`);
      if (router.canGoBack()) router.back();
      else router.replace("/account");
    },
  });
  const pending = submit.pending;
  const trimmed = description.trim();

  return (
    <KeyboardAvoidingView
      enabled={!call}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={styles.avoiding}
    >
      <SettingsScreen keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        <NativeSegmentedControl
          accessibilityLabel={t`Type`}
          disabled={pending}
          options={[
            { value: "feedback", label: t`Feedback` },
            { value: "bug", label: t`Bug` },
          ]}
          value={kind}
          onChange={setKind}
        />
        <SettingsGroup>
          <TextInput
            accessibilityLabel={t`Message`}
            autoFocus
            editable={!pending}
            maxLength={FEEDBACK_DESCRIPTION_MAX_LENGTH}
            multiline
            onChangeText={setDescription}
            placeholder={t`What happened or what would you like to see?`}
            placeholderTextColor={tokens.mutedForeground}
            style={styles.input}
            textAlignVertical="top"
            value={description}
          />
        </SettingsGroup>
        {submit.error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {errorText(submit.error, t`Could not send feedback`)}
          </Text>
        ) : null}
        <NativeActionButton
          disabled={pending || !trimmed}
          fill
          label={pending ? t`Sending…` : t`Send`}
          onPress={() => {
            if (trimmed) submit.run({ kind, description: trimmed });
          }}
          prominence="primary"
        />
      </SettingsScreen>
    </KeyboardAvoidingView>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    avoiding: { flex: 1 },
    content: { gap: 16 },
    input: {
      color: tokens.foreground,
      fontSize: 16,
      minHeight: 140,
      paddingHorizontal: 16,
      paddingVertical: 14,
    },
    error: {
      color: tokens.destructive,
      fontSize: 14,
      paddingHorizontal: 4,
    },
  });
}
