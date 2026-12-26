import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { signInProviders } from "@rakazo/contracts";
import {
  authCapabilities,
  authFlow,
  credentialIssue,
  initialAuthFlow,
  MAX_PASSWORD_LENGTH,
  PASSWORD_RULES,
  suggestEmailCorrection,
} from "@rakazo/core";
import { fetchFresh } from "@rakazo/core/query";
import { Redirect, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import {
  useCallback,
  useContext,
  useEffect,
  useReducer,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  TouchableWithoutFeedback,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Svg, { Path } from "react-native-svg";
import { NativeActionButton } from "../components/native/native-action-button";
import { SocialSignInButtons } from "../components/settings/social-sign-in-buttons";
import { currentApiBase } from "../lib/api/api";
import { switchAccount } from "../lib/api/api-server";
import { displayApiHost, usesCustomApiBase } from "../lib/api/endpoint";
import { serverHeaders } from "../lib/api/server-headers";
import { parkedAccounts, subscribeParkedAccounts } from "../lib/api/server-sessions";
import { settledSessionToken } from "../lib/api/session";
import { credentialIssueText, errorText } from "../lib/api/user-error";
import type { PasswordResetCapabilities } from "../lib/auth/api-auth";
import {
  passwordResetCapabilities,
  requestPasswordReset,
  sendSignInCode,
  signIn,
  signInWithCode,
  signUp,
} from "../lib/auth/api-auth";
import { initialAuthMode } from "../lib/auth/auth-routing";
import { passkeySignInAvailable, signInWithPasskey } from "../lib/auth/passkey";
import { continueWithSso } from "../lib/auth/sso";
import { CallKeyboardContext } from "../lib/calls/call-keyboard-context";
import { hasIncomingShare } from "../lib/composer/incoming-share";
import { FORM_COLUMN_WIDTH } from "../lib/layout/adaptive-layout";
import { useMobileTokens } from "../lib/native/native";
import { queryClient, rpcQuery } from "../lib/query/query";
import { confirmUnsentSendLoss } from "../lib/thread/send/unsent-send-warning";

const CODE_LENGTH = 6;

export default function SignIn() {
  const call = useContext(CallKeyboardContext);
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const router = useRouter();
  const { mode: requestedMode } = useLocalSearchParams<{ mode?: string | string[] }>();
  const [flow, dispatch] = useReducer(
    authFlow<PasswordResetCapabilities>,
    initialAuthMode(requestedMode),
    initialAuthFlow<PasswordResetCapabilities>,
  );
  const reset = authCapabilities(flow);
  const signupsClosed = reset?.registrationOpen === false;
  const mode = signupsClosed && flow.mode === "up" ? "in" : flow.mode;
  const capabilityError = flow.capabilities.status === "failed";
  const emailStep = flow.step === "email";
  const resetSent = flow.step === "sent";
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [emailBlurred, setEmailBlurred] = useState(false);
  const [warnedEmail, setWarnedEmail] = useState<string | null>(null);
  const emailSuggestion = mode === "up" ? suggestEmailCorrection(email) : null;
  const [password, setPassword] = useState("");
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [ready, setReady] = useState(false);
  const [hasSession, setHasSession] = useState(false);
  const [apiBase, setApiBase] = useState(() => currentApiBase());
  const [code, setCode] = useState("");
  const [passkeys, setPasskeys] = useState(false);
  // Adding an account parks the one in use; until another signs in, it is one tap away.
  const parked = useSyncExternalStore(subscribeParkedAccounts, parkedAccounts);
  const returnTo = parked.find((account) => account.apiBase === apiBase);

  useEffect(() => {
    setPasswordVisible(false);
  }, [mode, apiBase]);

  useFocusEffect(
    useCallback(() => {
      setApiBase(currentApiBase());
    }, []),
  );

  // A switch on the Server screen can bring back a session kept for the server chosen.
  useEffect(() => {
    let active = true;
    void settledSessionToken().then((token) => {
      if (!active) return;
      setHasSession(Boolean(token));
      setReady(true);
    });
    return () => {
      active = false;
    };
  }, [apiBase]);

  useEffect(() => {
    let active = true;
    dispatch({ type: "load" });
    setCode("");
    void passwordResetCapabilities()
      .then((capabilities) => {
        if (!active) return;
        dispatch({ type: "loaded", capabilities });
        if (!capabilities.passwordAuth) dispatch({ type: "switchMode", mode: "in" });
      })
      .catch(() => {
        if (active) dispatch({ type: "loadFailed" });
      });
    return () => {
      active = false;
    };
  }, [apiBase, flow.attempt]);

  useEffect(() => {
    let active = true;
    setPasskeys(false);
    void passkeySignInAvailable(reset).then((available) => {
      if (active) setPasskeys(available);
    });
    return () => {
      active = false;
    };
  }, [reset]);

  useEffect(() => {
    if (flow.step === "sent" || flow.step === "code") {
      AccessibilityInfo.announceForAccessibility(t`Check your email`);
    }
  }, [flow.step, t]);

  if (!ready) {
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: tokens.background,
          justifyContent: "center",
          padding: 24,
        }}
      >
        <ActivityIndicator color={tokens.mutedForeground} accessibilityLabel={t`Loading…`} />
      </View>
    );
  }
  if (hasSession) return <Redirect href={hasIncomingShare() ? "/share" : "/"} />;

  const providers = reset ? signInProviders(reset) : [];
  const codeFlow = Boolean(reset?.passwordAuth && reset.emailCode && mode !== "forgot");
  // A blank password asks for an emailed code, so code-only accounts need no toggle.
  const codeStep = codeFlow && flow.step === "code";
  const usingCode = codeFlow && (codeStep || !password);
  const chooser = Boolean(
    reset?.passwordAuth && providers.length > 0 && !emailStep && mode !== "forgot" && !codeStep,
  );
  const presented = Boolean(
    reset?.passwordAuth && providers.length > 0 && mode !== "forgot" && !codeStep && !resetSent,
  );

  async function submit(enteredCode = code) {
    if (pending || !reset?.passwordAuth) return;
    const issue = credentialIssue({
      email,
      password: mode === "forgot" || usingCode ? undefined : password,
    });
    if (issue) {
      setError(credentialIssueText(issue));
      return;
    }
    if (emailSuggestion && warnedEmail !== email) {
      setWarnedEmail(email);
      setEmailBlurred(true);
      AccessibilityInfo.announceForAccessibility(
        t`Did you mean ${ph({ email: emailSuggestion })}?`,
      );
      return;
    }
    // An unfinished code would spend one of the code's three attempts.
    if (codeStep && enteredCode.length !== CODE_LENGTH) return;
    setPending(true);
    setError(null);
    try {
      if (mode === "forgot") {
        if (!reset?.passwordReset || !reset.resetUrl) {
          throw new Error(t`Password recovery is not configured for this server`);
        }
        await requestPasswordReset(email.trim(), reset.resetUrl);
        dispatch({ type: "emailSent" });
        return;
      }
      if (usingCode && !codeStep) {
        const sentFrom = apiBase;
        await sendSignInCode(email.trim());
        if (currentApiBase() !== sentFrom) return;
        setCode("");
        dispatch({ type: "codeSent" });
        return;
      }
      // Everything past this point saves new credentials, which deletes the unsent
      // queue a server-rejected session kept; ask first, like a sign-out does.
      if (!(await confirmUnsentSendLoss("sign-in"))) return;
      if (usingCode) {
        const trimmedEmail = email.trim();
        await signInWithCode(
          trimmedEmail,
          enteredCode,
          // Only used when this creates the account.
          mode === "up" ? name.trim() || trimmedEmail.split("@")[0] || "User" : undefined,
        );
      } else if (mode === "up") {
        const trimmedEmail = email.trim();
        const result = await signUp(
          trimmedEmail,
          password,
          name.trim() || trimmedEmail.split("@")[0] || "User",
        );
        if (result.verificationRequired) {
          dispatch({ type: "emailSent" });
          return;
        }
      } else {
        await signIn(email.trim(), password);
      }
      await openApp();
    } catch (err) {
      setError(errorText(err, t`Could not continue`));
    } finally {
      setPending(false);
    }
  }

  // Any sign-in can create the account (a code, SSO), so ask the server rather than the form.
  async function openApp() {
    if (hasIncomingShare()) return router.replace("/share");
    const me = await fetchFresh(queryClient, rpcQuery("me")).catch(() => null);
    router.replace(me?.needsSignupSurvey ? "/signup-survey" : "/");
  }

  function startProvider(provider: (typeof providers)[number]) {
    return externalSignIn(() => continueWithSso("sign-in", provider.id));
  }

  async function externalSignIn(run: () => Promise<boolean>) {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      // External sign-ins save credentials too, so the kept queue gets the same question;
      // pending is already set, so the wait for the queue check cannot double-open it.
      if (!(await confirmUnsentSendLoss("sign-in"))) return;
      if (await run()) await openApp();
    } catch (err) {
      setError(errorText(err, t`Could not continue`));
    } finally {
      setPending(false);
    }
  }

  async function returnToAccount() {
    if (pending || !returnTo) return;
    // A session the server rejected keeps its unsent messages until another one starts.
    if (!(await confirmUnsentSendLoss("account-switch"))) return;
    setPending(true);
    setError(null);
    try {
      const switched = await switchAccount(
        { apiBase, headers: serverHeaders(apiBase) },
        returnTo.userId,
      );
      if (!switched.ok) setError(switched.error);
      else if (await settledSessionToken()) await openApp();
      else setError(t`Could not continue`);
    } finally {
      setPending(false);
    }
  }

  const custom = usesCustomApiBase(apiBase);
  // Inside the card, fields take the page color: the muted fill matches the card.
  const fieldBackground = presented ? tokens.background : tokens.muted;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: tokens.background }}>
      <KeyboardAvoidingView
        enabled={!call}
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <TouchableWithoutFeedback onPress={Keyboard.dismiss} accessible={false}>
          <View style={{ flex: 1 }}>
            <ScrollView
              contentContainerStyle={{
                flexGrow: 1,
                justifyContent: "center",
                width: "100%",
                maxWidth: FORM_COLUMN_WIDTH,
                alignSelf: "center",
                paddingHorizontal: 24,
                paddingVertical: 24,
              }}
              keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
              keyboardShouldPersistTaps="handled"
            >
              <View
                style={
                  presented
                    ? {
                        marginTop: 8,
                        borderWidth: 1,
                        borderColor: tokens.border,
                        backgroundColor: tokens.card,
                        borderRadius: 20,
                        paddingHorizontal: 20,
                        paddingVertical: 24,
                      }
                    : undefined
                }
              >
                {presented && emailStep ? (
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={8}
                    onPress={() => {
                      setError(null);
                      dispatch({ type: "back" });
                    }}
                    style={{
                      alignSelf: "flex-start",
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 2,
                      minHeight: 32,
                      marginBottom: 8,
                    }}
                  >
                    <Svg width={16} height={16} viewBox="0 0 24 24" fill="none">
                      <Path
                        d="M15 6 9 12l6 6"
                        stroke={tokens.mutedForeground}
                        strokeWidth={1.8}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </Svg>
                    <Text
                      style={{ color: tokens.mutedForeground, fontSize: 15, fontWeight: "500" }}
                    >
                      {t`Back`}
                    </Text>
                  </Pressable>
                ) : null}
                <Text
                  accessibilityRole="header"
                  style={{
                    color: tokens.foreground,
                    fontSize: 32,
                    fontWeight: "500",
                    textAlign: "center",
                  }}
                >
                  {resetSent || codeStep
                    ? t`Check your email`
                    : chooser
                      ? t`Welcome to Rakazo`
                      : presented && mode === "in"
                        ? t`Welcome back`
                        : presented && mode === "up"
                          ? t`Create your account`
                          : mode === "in"
                            ? t`Sign in to Rakazo`
                            : mode === "up"
                              ? t`Sign up for Rakazo`
                              : t`Reset your password`}
                </Text>
                {chooser ? (
                  <Text
                    style={{
                      color: tokens.mutedForeground,
                      fontSize: 15,
                      textAlign: "center",
                      marginTop: 8,
                    }}
                  >
                    {t`Your team of AI bots`}
                  </Text>
                ) : null}
                {resetSent ? (
                  <View style={{ alignItems: "center", marginTop: 28 }}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        dispatch({ type: "backToSignIn" });
                      }}
                    >
                      <Text style={{ color: tokens.foreground, fontSize: 15, fontWeight: "600" }}>
                        {t`Back to sign in`}
                      </Text>
                    </Pressable>
                  </View>
                ) : (
                  <>
                    {capabilityError ? (
                      <View accessibilityRole="alert">
                        <Text style={{ color: tokens.destructive }}>
                          {t`Could not load sign-in options`}
                        </Text>
                        <NativeActionButton
                          label={t`Retry`}
                          onPress={() => dispatch({ type: "retry" })}
                        />
                      </View>
                    ) : !reset ? (
                      <ActivityIndicator
                        color={tokens.mutedForeground}
                        accessibilityLabel={t`Loading…`}
                        style={{ marginTop: 16 }}
                      />
                    ) : null}
                    {!reset?.passwordAuth && mode !== "forgot" ? (
                      <SocialSignInButtons
                        providers={providers}
                        disabled={pending}
                        onPress={(providerId) => {
                          const provider = providers.find((item) => item.id === providerId);
                          if (provider) void startProvider(provider);
                        }}
                      />
                    ) : null}
                    {error && !reset?.passwordAuth ? (
                      <Text
                        accessibilityRole="alert"
                        style={{ color: tokens.destructive, marginTop: 12 }}
                      >
                        {error}
                      </Text>
                    ) : null}
                    {reset?.passwordAuth && codeStep ? (
                      <>
                        <TextInput
                          accessibilityLabel={t`Code`}
                          autoComplete="one-time-code"
                          autoFocus
                          keyboardType="number-pad"
                          maxLength={CODE_LENGTH}
                          placeholder={t`Code`}
                          placeholderTextColor={tokens.mutedForeground}
                          textContentType="oneTimeCode"
                          value={code}
                          onChangeText={(value) => {
                            const digits = value.replace(/\D/g, "").slice(0, CODE_LENGTH);
                            setCode(digits);
                            // iOS offers the code from Mail; a complete code signs in at once.
                            if (digits.length === CODE_LENGTH) void submit(digits);
                          }}
                          onSubmitEditing={() => void submit()}
                          style={{
                            marginTop: 28,
                            backgroundColor: fieldBackground,
                            borderRadius: 13,
                            padding: 16,
                            color: tokens.foreground,
                          }}
                        />
                        {error ? (
                          <Text style={{ color: tokens.destructive, marginTop: 12 }}>{error}</Text>
                        ) : null}
                        <NativeActionButton
                          disabled={pending || code.length < CODE_LENGTH}
                          label={pending ? t`Working…` : t`Continue`}
                          onPress={() => void submit()}
                          style={{ marginTop: 16 }}
                        />
                        <NativeActionButton
                          label={t`Back`}
                          prominence="quiet"
                          disabled={pending}
                          onPress={() => {
                            dispatch({ type: "back" });
                            setCode("");
                            setError(null);
                          }}
                          style={{ alignSelf: "center", marginTop: 16 }}
                        />
                      </>
                    ) : chooser ? (
                      <>
                        <SocialSignInButtons
                          providers={providers}
                          disabled={pending}
                          onEmail={() => {
                            setError(null);
                            dispatch({ type: "chooseEmail" });
                          }}
                          onPasskey={
                            passkeys
                              ? () => void externalSignIn(() => signInWithPasskey(reset))
                              : undefined
                          }
                          onPress={(providerId) => {
                            const provider = providers.find((item) => item.id === providerId);
                            if (provider) void startProvider(provider);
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
                      </>
                    ) : reset?.passwordAuth &&
                      mode === "forgot" &&
                      (!reset.passwordReset || !reset.resetUrl) ? (
                      <>
                        <Text
                          style={{
                            color: tokens.mutedForeground,
                            fontSize: 15,
                            lineHeight: 22,
                            marginTop: 20,
                            textAlign: "center",
                          }}
                        >
                          {t`Password reset emails aren’t enabled on this server because outgoing email isn’t configured.`}
                        </Text>
                        <Text
                          style={{
                            color: tokens.mutedForeground,
                            fontSize: 15,
                            lineHeight: 22,
                            marginTop: 12,
                            textAlign: "center",
                          }}
                        >
                          {t`Ask your server administrator for help, or configure an email provider on the server to enable password resets.`}
                        </Text>
                        <View
                          style={{
                            flexDirection: "row",
                            justifyContent: "center",
                            alignItems: "center",
                            marginTop: 24,
                          }}
                        >
                          <Pressable
                            accessibilityRole="button"
                            hitSlop={8}
                            onPress={() => {
                              dispatch({ type: "switchMode", mode: "in" });
                              setError(null);
                            }}
                          >
                            <Text
                              style={{ color: tokens.foreground, fontSize: 15, fontWeight: "600" }}
                            >
                              {t`Back to sign in`}
                            </Text>
                          </Pressable>
                        </View>
                      </>
                    ) : reset?.passwordAuth ? (
                      <>
                        {mode === "up" ? (
                          <TextInput
                            autoComplete="name"
                            placeholder={t`Name`}
                            placeholderTextColor={tokens.mutedForeground}
                            value={name}
                            onChangeText={setName}
                            style={{
                              marginTop: presented ? 20 : 28,
                              backgroundColor: fieldBackground,
                              borderRadius: 13,
                              padding: 16,
                              color: tokens.foreground,
                            }}
                          />
                        ) : null}
                        <TextInput
                          autoCapitalize="none"
                          autoComplete="email"
                          autoCorrect={false}
                          spellCheck={false}
                          keyboardType="email-address"
                          placeholder={t`Email`}
                          placeholderTextColor={tokens.mutedForeground}
                          value={email}
                          onChangeText={(value) => {
                            setEmail(value);
                            setEmailBlurred(false);
                          }}
                          onBlur={() => setEmailBlurred(true)}
                          style={{
                            marginTop: mode === "up" ? 12 : presented ? 20 : 28,
                            backgroundColor: fieldBackground,
                            borderRadius: 13,
                            padding: 16,
                            color: tokens.foreground,
                          }}
                        />
                        {emailSuggestion && emailBlurred ? (
                          <Pressable
                            accessibilityRole="button"
                            hitSlop={8}
                            onPress={() => setEmail(emailSuggestion)}
                            style={{ marginTop: 8, paddingHorizontal: 4 }}
                          >
                            <Text style={{ color: tokens.warning, fontSize: 14 }}>
                              {t`Did you mean ${ph({ email: emailSuggestion })}?`}
                            </Text>
                          </Pressable>
                        ) : null}
                        {mode !== "forgot" ? (
                          <View
                            style={{
                              marginTop: 12,
                              flexDirection: "row",
                              alignItems: "center",
                              backgroundColor: fieldBackground,
                              borderRadius: 13,
                            }}
                          >
                            <TextInput
                              autoComplete={mode === "in" ? "current-password" : "new-password"}
                              textContentType={mode === "in" ? "password" : "newPassword"}
                              passwordRules={mode === "in" ? undefined : PASSWORD_RULES}
                              maxLength={MAX_PASSWORD_LENGTH}
                              placeholder={t`Password`}
                              placeholderTextColor={tokens.mutedForeground}
                              returnKeyType="go"
                              autoCapitalize="none"
                              autoCorrect={false}
                              secureTextEntry={!passwordVisible}
                              value={password}
                              onChangeText={setPassword}
                              onSubmitEditing={() => void submit()}
                              style={{
                                flex: 1,
                                minWidth: 0,
                                padding: 16,
                                color: tokens.foreground,
                              }}
                            />
                            <NativeActionButton
                              accessibilityLabel={
                                passwordVisible ? t`Hide password` : t`Show password`
                              }
                              icon={{
                                ios: passwordVisible ? "eye.slash" : "eye",
                                android: passwordVisible ? "eye-off-outline" : "eye-outline",
                              }}
                              prominence="quiet"
                              onPress={() => setPasswordVisible((visible) => !visible)}
                              style={{
                                alignSelf: "center",
                                minWidth: 44,
                                minHeight: 44,
                                marginRight: 4,
                              }}
                            />
                          </View>
                        ) : null}
                        {error ? (
                          <Text style={{ color: tokens.destructive, marginTop: 12 }}>{error}</Text>
                        ) : null}
                        <NativeActionButton
                          disabled={pending}
                          label={
                            pending
                              ? t`Working…`
                              : usingCode
                                ? t`Continue`
                                : mode === "in"
                                  ? t`Sign in`
                                  : mode === "up"
                                    ? t`Sign up`
                                    : t`Send reset link`
                          }
                          onPress={() => void submit()}
                          style={{ marginTop: 16 }}
                        />
                        {passkeys && mode === "in" && !presented ? (
                          <NativeActionButton
                            label={t`Sign in with passkey`}
                            icon={{ ios: "key.fill", android: "key-outline" }}
                            prominence="secondary"
                            fill
                            disabled={pending}
                            onPress={() => void externalSignIn(() => signInWithPasskey(reset))}
                            style={{ marginTop: 12 }}
                          />
                        ) : null}
                        {mode === "in" ? (
                          <Pressable
                            accessibilityRole="button"
                            hitSlop={8}
                            onPress={() => {
                              dispatch({ type: "switchMode", mode: "forgot" });
                              setError(null);
                            }}
                            style={{ alignSelf: "center", marginTop: 16 }}
                          >
                            <Text
                              style={{ color: tokens.foreground, fontSize: 14, fontWeight: "600" }}
                            >
                              {t`Forgot password?`}
                            </Text>
                          </Pressable>
                        ) : null}
                        {signupsClosed && mode !== "forgot" ? null : (
                          <View
                            style={{
                              flexDirection: "row",
                              justifyContent: "center",
                              alignItems: "center",
                              marginTop: 24,
                            }}
                          >
                            <Text style={{ color: tokens.mutedForeground, fontSize: 15 }}>
                              {mode === "in"
                                ? t`Don’t have an account?`
                                : mode === "up"
                                  ? t`Already have an account?`
                                  : ""}
                            </Text>
                            <Pressable
                              accessibilityRole="button"
                              hitSlop={8}
                              onPress={() => {
                                dispatch({ type: "switchMode", mode: mode === "in" ? "up" : "in" });
                                setError(null);
                              }}
                              style={{ marginLeft: 5 }}
                            >
                              <Text
                                style={{
                                  color: tokens.foreground,
                                  fontSize: 15,
                                  fontWeight: "600",
                                }}
                              >
                                {mode === "in"
                                  ? t`Sign up`
                                  : mode === "up"
                                    ? t`Sign in`
                                    : t`Back to sign in`}
                              </Text>
                            </Pressable>
                          </View>
                        )}
                      </>
                    ) : null}
                  </>
                )}
              </View>
            </ScrollView>
            {returnTo ? (
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                hitSlop={12}
                onPress={() => void returnToAccount()}
                style={{ alignItems: "center", paddingHorizontal: 24, paddingTop: 8 }}
              >
                <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
                  {t`Back to ${ph({ email: returnTo.email })}`}
                </Text>
              </Pressable>
            ) : null}
            {!custom && !returnTo && !codeStep && mode !== "forgot" ? (
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                onPress={() => router.push("/pair")}
                style={{ alignItems: "center", paddingHorizontal: 24, paddingVertical: 12 }}
              >
                <Text style={{ color: tokens.foreground, fontSize: 15, fontWeight: "600" }}>
                  {t`Pair with computer`}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                custom
                  ? t`Custom server ${ph({ host: displayApiHost(apiBase) })}`
                  : t`Use a custom server`
              }
              hitSlop={{ bottom: 12 }}
              onPress={() => router.push("/server")}
              style={{
                alignItems: "center",
                paddingHorizontal: 24,
                paddingBottom: 12,
                paddingTop: 8,
              }}
            >
              {custom ? (
                <>
                  <Text style={{ color: tokens.mutedForeground, fontSize: 12 }}>
                    {t`Custom server`}
                  </Text>
                  <Text style={{ color: tokens.mutedForeground, fontSize: 13, marginTop: 2 }}>
                    {displayApiHost(apiBase)}
                  </Text>
                </>
              ) : (
                <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
                  {t`Use a custom server`}
                </Text>
              )}
            </Pressable>
          </View>
        </TouchableWithoutFeedback>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
