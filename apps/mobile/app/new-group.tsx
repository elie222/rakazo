import { useLingui } from "@lingui/react/macro";
import {
  canJoinGroup,
  defaultGroupName,
  GROUP_MEMBER_MAX,
  GROUP_MEMBER_MIN,
  GROUP_NAME_MAX_LENGTH,
} from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { Stack, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useContext, useEffect, useMemo, useState } from "react";
import { BackHandler, Platform, ScrollView, Text, TextInput, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { GroupAvatar } from "../components/bots/group-avatar";
import { BotChipPicker } from "../components/composer/bot-chip-picker";
import { GlassIconButton } from "../components/native/glass-icon-button";
import { NativeActionButton } from "../components/native/native-action-button";
import { SheetCloseButton } from "../components/native/sheet-close-button";
import type { MobileBot } from "../lib/api/mobile-types";
import { errorText } from "../lib/api/user-error";
import { CallKeyboardContext } from "../lib/calls/call-keyboard-context";
import { useSideInsets } from "../lib/layout/side-insets";
import { announceToScreenReader } from "../lib/native/announce";
import { hapticSuccess } from "../lib/native/haptics";
import { native, useMobileTokens } from "../lib/native/native";
import { iosAtLeast } from "../lib/native/native-controls";
import { formRead, queryClient, rpcQuery, useSave } from "../lib/query/query";
import {
  addToSearchInbox,
  isSearchInboxSession,
  searchInboxSession,
} from "../lib/search/search-inbox";

export default function NewGroup() {
  const call = useContext(CallKeyboardContext);
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const router = useRouter();
  const { spaceId } = useLocalSearchParams<{ spaceId?: string }>();
  const navigation = useNavigation();
  const headerHeight = useHeaderHeight();
  // Ignore a previous visit’s copy until this sheet has fetched its roster.
  const botsRead = useQuery(formRead(rpcQuery("bots/list", undefined, spaceId)), queryClient);
  const listed = botsRead.isFetchedAfterMount ? botsRead.data : undefined;
  const bots = useMemo<MobileBot[]>(() => (listed ?? []).filter(canJoinGroup), [listed]);
  const [step, setStep] = useState<"bots" | "name">("bots");
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const picked = selected.flatMap((id) => bots.find((bot) => bot.id === id) ?? []);
  const valid = picked.length >= GROUP_MEMBER_MIN && picked.length <= GROUP_MEMBER_MAX;
  const creationError = (failure: Error) => errorText(failure, t`Could not create group`);
  const creation = useSave({
    target: spaceId ? { scope: "space", spaceId } : undefined,
    save: async (
      ask: { name: string; botIds: string[]; askedIn: ReturnType<typeof searchInboxSession> },
      send,
    ) => {
      const group = await send("groups/create", { name: ask.name, botIds: ask.botIds });
      if (!isSearchInboxSession(ask.askedIn)) return;
      if (navigation.isFocused()) hapticSuccess();
      // The group exists by now, so it is opened even when this sheet has been closed meanwhile.
      addToSearchInbox({ kind: "group", group }, ask.askedIn);
      router.replace({
        pathname: "/group-thread",
        params: { groupId: group.id, name: group.name, spaceId: group.spaceId ?? spaceId },
      });
    },
    // Create keeps focus after a failure, so VoiceOver and TalkBack are told as well as shown.
    onFailed: (failure) => announceToScreenReader(creationError(failure)),
    closesScreen: true,
  });
  const pending = creation.pending;
  if (listed && !pending && picked.length !== selected.length) {
    setSelected(picked.map((bot) => bot.id));
    setStep("bots");
  }
  const error = creation.error ? creationError(creation.error) : null;
  const goBack = () => {
    if (!pending) setStep("bots");
  };
  function close() {
    if (router.canDismiss()) router.dismiss();
    else if (router.canGoBack()) router.back();
    else router.replace("/");
  }
  useEffect(() => {
    if (step !== "name") return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!pending) setStep("bots");
      return true;
    });
    return () => subscription.remove();
  }, [step, pending]);

  function create() {
    if (!valid) return;
    creation.run({
      name: name.trim() || defaultGroupName(picked.map((bot) => bot.name)),
      botIds: selected,
      askedIn: searchInboxSession(),
    });
  }
  return (
    <>
      <Stack.Screen
        options={{
          title: t`New group chat`,
          headerTransparent: true,
          headerStyle: { backgroundColor: "transparent" },
          headerBackVisible: false,
          headerLeft: () =>
            step === "bots" ? (
              <SheetCloseButton onPress={close} />
            ) : (
              <GlassIconButton
                accessibilityLabel={t`Back`}
                ios="chevron.left"
                android="chevron-back"
                onPress={goBack}
              />
            ),
          headerRight: () =>
            step === "bots" ? (
              <NativeActionButton
                label={t`Next`}
                disabled={!valid}
                size="compact"
                onPress={() => setStep("name")}
                style={{ borderRadius: 24 }}
              />
            ) : null,
          ...(iosAtLeast(26)
            ? {
                unstable_headerLeftItems: () => [
                  {
                    type: "button" as const,
                    label: step === "bots" ? t`Close` : t`Back`,
                    icon: {
                      type: "sfSymbol" as const,
                      name: step === "bots" ? "xmark" : "chevron.left",
                    },
                    onPress: step === "bots" ? close : goBack,
                    disabled: pending,
                  },
                ],
                unstable_headerRightItems: () =>
                  step === "bots"
                    ? [
                        {
                          type: "button" as const,
                          label: t`Next`,
                          icon: { type: "sfSymbol" as const, name: "chevron.right" },
                          variant: "prominent" as const,
                          tintColor: tokens.primary,
                          disabled: !valid,
                          onPress: () => setStep("name"),
                        },
                      ]
                    : [],
              }
            : {}),
        }}
      />
      {/* Shrinks above the keyboard so Skip/Create and the last bot rows stay reachable. */}
      <KeyboardAvoidingView
        enabled={!call}
        behavior="padding"
        automaticOffset
        style={{ flex: 1, backgroundColor: tokens.background }}
      >
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          style={[{ flex: 1 }, sideInsets]}
          contentContainerStyle={{
            flexGrow: 1,
            padding: 24,
            paddingTop: Platform.OS === "ios" ? 24 : headerHeight + 24,
          }}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
        >
          {step === "bots" ? (
            <BotChipPicker bots={bots} selected={selected} onChange={setSelected} />
          ) : (
            <View key="name" style={{ flex: 1 }}>
              <View style={{ alignItems: "center", marginTop: 24, marginBottom: 32 }}>
                <GroupAvatar
                  size={120}
                  members={picked
                    .slice(0, 3)
                    .map((bot) => ({ botId: bot.id, color: bot.color, avatarSet: bot.avatarSet }))}
                />
              </View>
              <TextInput
                autoFocus
                value={name}
                onChangeText={setName}
                maxLength={GROUP_NAME_MAX_LENGTH}
                autoCapitalize="words"
                autoCorrect={false}
                autoComplete="off"
                textContentType="none"
                editable={!pending}
                placeholder={t`Ex: Project Falcon`}
                placeholderTextColor={tokens.mutedForeground}
                returnKeyType="done"
                onSubmitEditing={create}
                style={{
                  height: 56,
                  borderRadius: 11,
                  backgroundColor: native.fill,
                  color: tokens.foreground,
                  fontSize: 22,
                  fontWeight: "600",
                  textAlign: "center",
                  paddingHorizontal: 14,
                }}
              />
              {error ? (
                <Text
                  accessibilityRole="alert"
                  style={{ color: tokens.destructive, marginTop: 12 }}
                >
                  {error}
                </Text>
              ) : null}
              <View style={{ marginTop: "auto", paddingTop: 48, paddingBottom: 16 }}>
                <NativeActionButton
                  fill
                  label={
                    pending ? t`Creating…` : name.trim() ? t`Create` : t`Create without a name`
                  }
                  prominence={name.trim() ? "primary" : "quiet"}
                  disabled={pending}
                  onPress={create}
                  style={{ borderRadius: 28 }}
                />
              </View>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </>
  );
}
