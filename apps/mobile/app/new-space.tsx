import { useLingui } from "@lingui/react/macro";
import { Stack, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useState } from "react";
import { AccessibilityInfo, Alert, ScrollView, Text, TextInput } from "react-native";
import { NativeActionButton } from "../components/native/native-action-button";
import { cancelHeaderOptions } from "../components/native/sheet-header";
import { errorText } from "../lib/api/user-error";
import { useSideInsets } from "../lib/layout/side-insets";
import { hapticSuccess } from "../lib/native/haptics";
import { native, useMobileTokens } from "../lib/native/native";
import { useSave } from "../lib/query/query";
import { ACCOUNT_SETTINGS } from "../lib/query/settings-target";
import { isSearchInboxSession, searchInboxSession } from "../lib/search/search-inbox";
import { refreshOrganizations, selectSpaceAcrossOrganizations } from "../lib/spaces/organizations";

export default function NewSpace() {
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const router = useRouter();
  const { spaceId } = useLocalSearchParams<{ spaceId?: string }>();
  const navigation = useNavigation();
  const [name, setName] = useState("");
  const creationError = (failure: Error) => errorText(failure, t`Could not create space`);
  const creation = useSave({
    target: spaceId ? { scope: "space", spaceId } : ACCOUNT_SETTINGS,
    save: async (ask: { name: string; askedIn: ReturnType<typeof searchInboxSession> }, send) => {
      const space = await send("spaces/create", { name: ask.name });
      if (!isSearchInboxSession(ask.askedIn)) return;
      if (navigation.isFocused()) hapticSuccess();
      void refreshOrganizations();
      // The Space exists by now, so it is opened even when this sheet has been closed meanwhile.
      const opened = await selectSpaceAcrossOrganizations(space.id);
      if (!isSearchInboxSession(ask.askedIn)) return;
      if (!opened)
        Alert.alert(t`Space created`, t`It could not be opened. Try again from the sidebar.`);
      router.dismissAll();
      router.replace("/");
    },
    // VoiceOver and TalkBack keep focus on the button, so the failure is spoken here as well.
    onFailed: (failure) => AccessibilityInfo.announceForAccessibility(creationError(failure)),
    closesScreen: true,
  });
  const pending = creation.pending;
  const error = creation.error ? creationError(creation.error) : null;

  function create() {
    const trimmed = name.trim();
    if (trimmed) creation.run({ name: trimmed, askedIn: searchInboxSession() });
  }

  return (
    <>
      <Stack.Screen options={cancelHeaderOptions(t`Cancel`, () => router.back())} />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        style={[{ flex: 1, backgroundColor: tokens.background }, sideInsets]}
        contentContainerStyle={{ padding: 24 }}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>{t`Name`}</Text>
        <TextInput
          accessibilityLabel={t`Name`}
          autoFocus
          value={name}
          maxLength={60}
          onChangeText={setName}
          onSubmitEditing={create}
          placeholder={t`Customer support`}
          placeholderTextColor={tokens.mutedForeground}
          returnKeyType="done"
          style={{
            marginTop: 8,
            backgroundColor: native.fill,
            borderRadius: 11,
            padding: 14,
            color: tokens.foreground,
            fontSize: 16,
          }}
        />
        {error ? (
          <Text accessibilityRole="alert" style={{ color: tokens.destructive, marginTop: 14 }}>
            {error}
          </Text>
        ) : null}
        <NativeActionButton
          disabled={!name.trim() || pending}
          label={pending ? t`Creating…` : t`Create space`}
          onPress={create}
          style={{ marginTop: 20 }}
        />
      </ScrollView>
    </>
  );
}
