import { useLingui } from "@lingui/react/macro";
import { BOT_SECTION_NAME_MAX_LENGTH } from "@rakazo/contracts";
import { chooseSpaceId } from "@rakazo/core";
import { Stack, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { AccessibilityInfo, ScrollView, Text, TextInput, View } from "react-native";
import { NativeActionButton } from "../components/native/native-action-button";
import { cancelHeaderOptions } from "../components/native/sheet-header";
import { MenuPicker } from "../components/ui/menu-picker";
import { selectedSpaceId } from "../lib/api/api";
import { errorText } from "../lib/api/user-error";
import { useSideInsets } from "../lib/layout/side-insets";
import { hapticSuccess } from "../lib/native/haptics";
import { native, useMobileTokens } from "../lib/native/native";
import { rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

const NO_SPACES: never[] = [];

export default function NewSection() {
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const router = useRouter();
  const spacesRead = useScreenQuery(rpcQuery("spaces/list"));
  const spaces = spacesRead.data?.spaces ?? NO_SPACES;
  const spacesReady = spacesRead.data !== undefined || spacesRead.isError;
  const [spaceId, setSpaceId] = useState(() => selectedSpaceId() ?? undefined);
  useEffect(() => {
    const available = spacesRead.data?.spaces ?? [];
    if (available.length === 0) return;
    setSpaceId((current) => chooseSpaceId(current, available, spacesRead.data?.current.id));
  }, [spacesRead.data]);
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
  const error = creation.error ? creationError(creation.error) : null;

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
        {spaces.length > 1 ? (
          <View style={{ marginBottom: 20 }}>
            <MenuPicker
              label={t`Space`}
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
