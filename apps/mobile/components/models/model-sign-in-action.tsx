import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { daysUntilSignInExpiry } from "@rakazo/core";
import { Text } from "react-native";
import { useMobileTokens } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";

/** Pre-expiry warning and renew/sign-in button for a model subscription connection. */
export function ModelSignInAction({
  authKind,
  signInExpiresAt,
  reconnectRequired,
  busy,
  oauthPending,
  hasSetup,
  oauthLabel,
  onStart,
  secondaryStyle,
}: {
  authKind?: string;
  signInExpiresAt?: string;
  reconnectRequired?: boolean;
  busy: boolean;
  oauthPending: boolean;
  hasSetup: boolean;
  oauthLabel?: string;
  onStart: () => void;
  secondaryStyle: object;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const expiringDays =
    signInExpiresAt && !reconnectRequired ? daysUntilSignInExpiry(signInExpiresAt) : null;
  return (
    <>
      {expiringDays !== null ? (
        <Text style={[secondaryStyle, { color: tokens.warning, marginTop: 12 }]}>
          {expiringDays <= 0
            ? t`Your sign-in ends today.`
            : expiringDays === 1
              ? t`Your sign-in ends tomorrow.`
              : t`Your sign-in ends in ${ph({ days: expiringDays })} days.`}
        </Text>
      ) : null}
      <NativeActionButton
        disabled={busy}
        fill
        label={
          oauthPending
            ? t`Starting…`
            : authKind === "oauth"
              ? t`Sign in again`
              : hasSetup
                ? t`2. Get a sign-in code`
                : (oauthLabel ?? t`Sign in`)
        }
        onPress={onStart}
        prominence={hasSetup ? "primary" : "secondary"}
        style={{ marginTop: 12 }}
      />
    </>
  );
}
