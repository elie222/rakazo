import { useLingui } from "@lingui/react/macro";
import type { AccountSecurity } from "@rakazo/contracts";
import { deletionConfirmed, deletionProviders } from "@rakazo/contracts";
import { useRef, useState } from "react";
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { promptAccountDeletion } from "../../lib/account/delete-account-prompt";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import {
  deleteAccount,
  fetchAccountSecurity,
  requestAccountDeletionCode,
} from "../../lib/auth/api-auth";
import { replaceWithSignIn } from "../../lib/auth/auth-routing";
import { forgetSignedIn } from "../../lib/auth/returning-user";
import { continueWithSso } from "../../lib/auth/sso";
import { storeCancelRequired } from "../../lib/billing/store-cancel";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";
import { ErrorText } from "../ui/error-text";

/**
 * Deleting the account: confirms it's the owner (password, a fresh SSO sign-in, or an emailed
 * code), deletes, and returns to sign-in. Render `dialog`; `error` is for the screen while the
 * dialog is closed.
 */
export function useAccountDeletion({
  onSecurity,
}: {
  onSecurity?: (security: AccountSecurity) => void;
} = {}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const sideInsets = useSideInsets();
  const [open, setOpen] = useState(false);
  const [security, setSecurityState] = useState<AccountSecurity | null>(null);
  const [storeBills, setStoreBills] = useState(false);
  const [codeSent, setCodeSent] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const consequences = t`This permanently deletes your account, bots, conversations, memories, files, and saved connections. This cannot be undone.`;
  const storeNotice = t`Your App Store subscription keeps billing until you cancel it in the App Store.`;
  const disabled =
    pending || (!confirmed && (security?.hasPassword ? !password : !codeSent || !password.trim()));

  function setSecurity(value: AccountSecurity) {
    setSecurityState(value);
    onSecurity?.(value);
  }

  async function run(action: () => Promise<void>) {
    // One operation at a time, even before the render that shows `pending`.
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err, t`Could not continue`));
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  // Cancelling dismisses the dialog's error too, so it does not reappear behind it.
  function close() {
    if (pending) return;
    setOpen(false);
    setPassword("");
    setError(null);
  }

  async function request() {
    if (pending || busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    let keepsBilling = false;
    try {
      const [value, required] = await Promise.all([fetchAccountSecurity(), storeCancelRequired()]);
      keepsBilling = required;
      setStoreBills(required);
      setSecurity(value);
      setConfirmed(deletionConfirmed(value));
      if (!value.hasPassword || deletionConfirmed(value)) {
        setPassword("");
        setCodeSent(false);

        setOpen(true);
        return;
      }
    } catch (err) {
      setError(errorText(err, t`Could not continue`));
      return;
    } finally {
      busy.current = false;
      setPending(false);
    }

    const prompted = promptAccountDeletion({
      title: t`Delete your account?`,
      message: keepsBilling ? `${consequences}\n\n${storeNotice}` : consequences,
      cancelLabel: t`Cancel`,
      deleteLabel: t`Delete`,
      onSubmit: (value) => void submit(value, true),
    });
    if (!prompted) {
      setPassword("");
      setOpen(true);
    }
  }

  async function submit(value: string, hasPassword = security?.hasPassword === true) {
    if ((!value && !confirmed) || pending || busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      if (hasPassword && !confirmed) await deleteAccount(value);
      else {
        const current = await fetchAccountSecurity();
        // A password gained while the dialog was open turns the code field into a
        // password field; the code must not survive as its value.
        if (current.hasPassword !== security?.hasPassword) setPassword("");
        setSecurity(current);
        setConfirmed(deletionConfirmed(current));
        const token = codeSent ? value.trim() : undefined;
        // Nothing can be sent without a password, a fresh sign-in proof, or a code:
        // an expired proof says so; the switched field asks for the new password.
        if (current.hasPassword && !deletionConfirmed(current)) return;
        if (!deletionConfirmed(current) && !token) {
          setError(t`Sign in again`);
          return;
        }
        await deleteAccount(undefined, deletionConfirmed(current) ? undefined : token);
      }
      setOpen(false);
      await forgetSignedIn();
      replaceWithSignIn("/sign-in");
    } catch (err) {
      setError(errorText(err, t`Could not delete account`));
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  const dialog = open ? (
    <Modal
      transparent={Platform.OS !== "ios"}
      animationType={Platform.OS === "ios" ? "slide" : "fade"}
      presentationStyle={Platform.OS === "ios" ? "pageSheet" : "overFullScreen"}
      // A swipe goes through close(), so it is off while a deletion is in flight.
      allowSwipeDismissal={!pending}
      onRequestClose={close}
    >
      <View
        style={Platform.OS === "ios" ? { ...styles.sheet, ...sideInsets } : styles.dialogOverlay}
      >
        {Platform.OS !== "ios" ? (
          <Pressable
            accessibilityLabel={t`Cancel`}
            style={StyleSheet.absoluteFill}
            onPress={close}
          />
        ) : null}
        <ScrollView
          // The sheet sits below the window top, so the scroll view measures the keyboard itself.
          automaticallyAdjustKeyboardInsets
          bounces={false}
          // Page sheets keep their actions clear of the home indicator.
          contentContainerStyle={
            Platform.OS === "ios"
              ? [styles.dialog, { paddingBottom: DIALOG_PADDING + insets.bottom }]
              : styles.dialog
          }
          keyboardShouldPersistTaps="handled"
          style={Platform.OS === "ios" ? styles.sheetScroll : styles.dialogScroll}
        >
          <Text style={styles.dialogTitle}>{t`Delete your account?`}</Text>
          <Text style={styles.dialogBody}>{consequences}</Text>
          {storeBills ? <Text style={styles.dialogBody}>{storeNotice}</Text> : null}
          {!confirmed && !security?.hasPassword ? (
            <>
              {(security ? deletionProviders(security) : []).map((provider) => (
                <NativeActionButton
                  key={provider.id}
                  label={provider.id === "google" ? t`Continue with Google` : t`Sign in again`}
                  disabled={pending}
                  onPress={() =>
                    void run(async () => {
                      setConfirmed(await continueWithSso("reauthenticate", provider.id));
                    })
                  }
                />
              ))}
              {security?.emailDeletion ? (
                <NativeActionButton
                  label={codeSent ? t`Resend code` : t`Send deletion code`}
                  disabled={pending}
                  onPress={() =>
                    void run(async () => {
                      await requestAccountDeletionCode();
                      setPassword("");
                      setCodeSent(true);
                    })
                  }
                />
              ) : null}
            </>
          ) : null}
          {!confirmed && codeSent && !security?.hasPassword ? (
            <Text style={styles.dialogBody}>{t`Check your email for the deletion code`}</Text>
          ) : null}
          {!confirmed && (security?.hasPassword || codeSent) ? (
            <TextInput
              accessibilityLabel={security?.hasPassword ? t`Current password` : t`Deletion code`}
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
              editable={!pending}
              onChangeText={(next) => {
                setPassword(next);
                setError(null);
              }}
              placeholder={security?.hasPassword ? t`Current password` : t`Deletion code`}
              placeholderTextColor={native.tertiaryLabel}
              secureTextEntry={security?.hasPassword}
              style={styles.dialogInput}
              textContentType={security?.hasPassword ? "password" : "oneTimeCode"}
              value={password}
            />
          ) : null}
          {error ? <ErrorText>{error}</ErrorText> : null}
          <View style={styles.dialogActions}>
            <NativeActionButton
              label={t`Cancel`}
              disabled={pending}
              onPress={close}
              prominence="plain"
            />
            <NativeActionButton
              label={t`Delete`}
              disabled={disabled}
              onPress={() => void submit(password)}
              prominence="destructive"
              fill={false}
            />
          </View>
        </ScrollView>
      </View>
    </Modal>
  ) : null;

  return { request, run, pending, error: open ? null : error, dialog };
}

const DIALOG_PADDING = 18;

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    sheet: {
      flex: 1,
      paddingTop: 12,
      backgroundColor: native.page,
    },
    sheetScroll: {
      flex: 1,
    },
    dialogOverlay: {
      flex: 1,
      justifyContent: "center",
      padding: 24,
      backgroundColor: tokens.overlay,
    },
    dialogScroll: {
      flexGrow: 0,
      flexShrink: 1,
      maxHeight: "100%",
      borderRadius: 14,
      backgroundColor: native.page,
    },
    dialog: {
      padding: DIALOG_PADDING,
      gap: 12,
    },
    dialogTitle: {
      color: native.label,
      fontSize: 17,
      fontWeight: "600",
    },
    dialogBody: {
      color: native.secondaryLabel,
      fontSize: 14,
      lineHeight: 20,
    },
    dialogInput: {
      height: 48,
      borderRadius: 12,
      backgroundColor: native.fill,
      color: native.label,
      paddingHorizontal: 14,
      fontSize: 16,
    },
    dialogActions: {
      flexDirection: "row",
      justifyContent: "flex-end",
      alignItems: "center",
      gap: 12,
    },
  });
}
