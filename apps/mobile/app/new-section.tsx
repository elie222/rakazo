import { useLingui } from "@lingui/react/macro";
import { BOT_SECTION_NAME_MAX_LENGTH } from "@rakazo/contracts";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { AccessibilityInfo, ScrollView, Text, TextInput, View } from "react-native";
import { NativeActionButton } from "../components/native/native-action-button";
import { cancelHeaderOptions } from "../components/native/sheet-header";
import { MenuPicker } from "../components/ui/menu-picker";
import { errorText } from "../lib/api/user-error";
import { useCreationSpace } from "../lib/inbox/use-creation-space";
import { useSideInsets } from "../lib/layout/side-insets";
import { hapticSuccess } from "../lib/native/haptics";
import { native, useMobileTokens } from "../lib/native/native";
import { useSave } from "../lib/query/query";

export default function NewSection() {
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const router = useRouter();
  const params = useLocalSearchParams<{ spaceId?: string }>();
  const { spaces, spaceId, setSpaceId, spacesReady, targetMissing, loading } = useCreationSpace(
    params.spaceId,
  );
  const [name, setName] = useState("");
  const creationError = (failure: Error) => errorText(failure, t`Could not create section`);
  const creation = useSave({
    target: spaceId ? { scope: "space", spaceId } : undefined,
    save: async (sectionName: string, send) => {
      await send("botSections/create", { name: sectionName });
    },
    onSaved: () => {
      hapticSuccess();
      router.back();
    },
    onFailed: (failure) => AccessibilityInfo.announceForAccessibility(creationError(failure)),
    closesScreen: true,
  });
  const pending = creation.pending;
  const error =
    targetMissing && !loading
      ? t`Could not switch spaces`
      : creation.error
        ? creationError(creation.error)
        : null;

  function create() {
    const trimmed = name.trim();
    if (trimmed && spacesReady) creation.run(trimmed);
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
        {spaces.length > 1 || (targetMissing && spaces.length === 1) ? (
          <View style={{ marginBottom: 20 }}>
            <MenuPicker
              label={t`Space`}
              placeholder={t`Select`}
              choices={spaces.map((space) => ({ key: space.id, label: space.name }))}
              value={spaceId ?? ""}
              onChange={setSpaceId}
              disabled={pending}
            />
          </View>
        ) : null}
        <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>{t`Name`}</Text>
        <TextInput
          accessibilityLabel={t`Name`}
          autoFocus
          value={name}
          maxLength={BOT_SECTION_NAME_MAX_LENGTH}
          onChangeText={setName}
          onSubmitEditing={create}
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
          disabled={!name.trim() || pending || !spacesReady}
          label={pending ? t`Creating…` : t`Create section`}
          onPress={create}
          style={{ marginTop: 20 }}
        />
      </ScrollView>
    </>
  );
}
