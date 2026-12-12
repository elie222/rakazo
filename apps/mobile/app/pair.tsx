import { useLingui } from "@lingui/react/macro";
import { parsePhonePairingParams, parsePhonePairingUrl } from "@rakazo/contracts";
import { Stack, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { CommonActions } from "expo-router/react-navigation";
import { useContext, useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeActionButton } from "../components/native/native-action-button";
import { cancelHeaderOptions } from "../components/native/sheet-header";
import { displaySavedServer } from "../lib/api/endpoint";
import { errorText } from "../lib/api/user-error";
import { pairedSessionStack, pairingBlockedBySettings } from "../lib/auth/auth-routing";
import { pairWithDesktopServer } from "../lib/auth/phone-pairing";
import { CallKeyboardContext } from "../lib/calls/call-keyboard-context";
import { hasIncomingShare } from "../lib/composer/incoming-share";
import { useSideInsets } from "../lib/layout/side-insets";
import { announceToScreenReader } from "../lib/native/announce";
import { useMobileTokens } from "../lib/native/native";
import { useSave } from "../lib/query/query";
import { confirmUnsentSendLoss } from "../lib/thread/send/unsent-send-warning";

function singleParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

function defaultPhoneDeviceName(): string {
  if (Platform.OS === "ios") return Platform.isPad ? "iPad" : "iPhone";
  if (Platform.OS === "android") return "Android";
  return "Phone";
}

export default function PairScreen() {
  const call = useContext(CallKeyboardContext);
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const router = useRouter();
  const navigation = useNavigation();
  const params = useLocalSearchParams<{ server?: string | string[]; code?: string | string[] }>();
  const linkServer = singleParam(params.server);
  const linkCode = singleParam(params.code);
  const fromLink = Boolean(linkServer || linkCode);

  const [pastedLink, setPastedLink] = useState("");
  const [error, setError] = useState<string | null>(null);
  const active = useRef(true);
  const pairingAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      active.current = false;
      pairingAbort.current?.abort();
    };
  }, []);

  function close() {
    if (!active.current) return;
    active.current = false;
    pairingAbort.current?.abort();
    if (router.canGoBack()) router.back();
    else router.replace("/sign-in");
  }

  function fail(message: string) {
    setError(message);
    announceToScreenReader(message);
  }

  const parsed = fromLink
    ? parsePhonePairingParams(linkServer, linkCode)
    : pastedLink.trim()
      ? parsePhonePairingUrl(pastedLink)
      : null;
  const parsedReasonError =
    parsed && !parsed.ok
      ? parsed.reason === "insecure-http"
        ? t`Public servers need https://. HTTP only works on your local network.`
        : parsed.reason === "invalid-code"
          ? t`This pairing code is invalid. Create a new one on your computer.`
          : t`That doesn’t look like a Rakazo pairing link.`
      : null;

  const connect = useSave({
    save: async (target: { server: string; code: string }) => {
      setError(null);
      const current = navigation.getState();
      if (!current) return false;
      if (pairingBlockedBySettings(current)) {
        fail(t`Cancel pairing, finish your edits in Settings, then open the pairing link again.`);
        return false;
      }
      if (!(await confirmUnsentSendLoss("server-switch"))) {
        return false;
      }
      if (!active.current) return false;
      const controller = new AbortController();
      pairingAbort.current = controller;
      try {
        await pairWithDesktopServer({
          server: target.server,
          code: target.code,
          deviceName: defaultPhoneDeviceName(),
          signal: controller.signal,
        });
      } catch (err) {
        if (active.current) fail(errorText(err, t`Could not pair with that computer`));
        return;
      } finally {
        if (pairingAbort.current === controller) pairingAbort.current = null;
      }
      if (!active.current) return;
      const stack = navigation.getState();
      if (!stack) return;
      navigation.dispatch({
        ...CommonActions.reset(pairedSessionStack(stack, hasIncomingShare())),
        target: stack.key,
      });
    },
  });
  const busy = connect.pending;

  const isPlainHttp = parsed?.ok ? parsed.server.startsWith("http://") : false;

  return (
    <SafeAreaView edges={["bottom"]} style={{ flex: 1, backgroundColor: tokens.background }}>
      <Stack.Screen
        options={{
          title: t`Pair with computer`,
          ...cancelHeaderOptions(t`Cancel`, close),
        }}
      />
      <KeyboardAvoidingView
        enabled={!call}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={{ flex: 1 }}
      >
        <ScrollView
          style={sideInsets}
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            paddingHorizontal: 24,
            paddingTop: 16,
            paddingBottom: 24,
            gap: 16,
          }}
          keyboardShouldPersistTaps="handled"
        >
          {!fromLink ? (
            <>
              <View style={{ gap: 8 }}>
                <Text style={{ color: tokens.mutedForeground, fontSize: 14, lineHeight: 20 }}>
                  {t`Pairing is for Rakazo running on your computer. For a separate server, enter its address on the Server screen.`}
                </Text>
                <Text style={{ color: tokens.mutedForeground, fontSize: 14, lineHeight: 20 }}>
                  {t`On your computer, open Settings → Computers & phones. Turn on Phone access and choose Pair phone. Scan the QR code with your camera or paste the link below.`}
                </Text>
              </View>
              <TextInput
                testID="pairing-link-input"
                accessibilityLabel={t`Pairing link`}
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect={false}
                editable={!busy}
                onChangeText={(value) => {
                  setPastedLink(value);
                  setError(null);
                }}
                onSubmitEditing={() => {
                  if (parsed?.ok) connect.run({ server: parsed.server, code: parsed.code });
                }}
                placeholder="rakazo://pair?…"
                placeholderTextColor={tokens.mutedForeground}
                returnKeyType="go"
                style={{
                  backgroundColor: tokens.muted,
                  borderRadius: 13,
                  padding: 16,
                  color: tokens.foreground,
                  fontSize: 16,
                }}
                value={pastedLink}
              />
            </>
          ) : null}

          {parsed?.ok ? (
            <View
              style={{
                backgroundColor: tokens.muted,
                borderRadius: 13,
                padding: 16,
                gap: 6,
              }}
            >
              <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
                {isPlainHttp ? t`Local network (HTTP)` : t`Encrypted connection (HTTPS)`}
              </Text>
              <Text
                testID="pairing-server-address"
                selectable
                style={{ color: tokens.foreground, fontSize: 16, fontWeight: "500" }}
              >
                {displaySavedServer(parsed.server)}
              </Text>
              <Text style={{ color: tokens.mutedForeground, fontSize: 13, marginTop: 4 }}>
                {isPlainHttp
                  ? t`Works while this phone is on the same Wi-Fi network as your computer.`
                  : t`Connects to your computer over HTTPS.`}
              </Text>
            </View>
          ) : null}

          {(error ?? parsedReasonError) ? (
            <Text accessibilityRole="alert" style={{ color: tokens.destructive, fontSize: 14 }}>
              {error ?? parsedReasonError}
            </Text>
          ) : null}

          <NativeActionButton
            disabled={busy || !parsed?.ok}
            label={busy ? t`Connecting…` : t`Connect`}
            onPress={() => {
              if (parsed?.ok) connect.run({ server: parsed.server, code: parsed.code });
            }}
          />
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
