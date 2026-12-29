import { Trans, useLingui } from "@lingui/react/macro";
import { Button, toast } from "@rakazo/ui-web";
import { LogOut } from "lucide-react";
import { useState } from "react";
import { signOutOtherDevices } from "../../lib/auth/account-security";
import { useSave } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { ConfirmDialog } from "../ConfirmDialog";
import { SettingsRow } from "../settings/SettingsRows";

export function SignOutOtherDevices() {
  const { t } = useLingui();
  const [confirming, setConfirming] = useState(false);
  const signOut = useSave({
    save: () => signOutOtherDevices(),
    onSaved: () => {
      setConfirming(false);
      toast.success(t`Signed out other devices`);
    },
  });

  return (
    <SettingsRow
      label={<Trans>Sign out other devices</Trans>}
      control={
        <Button variant="destructive-secondary" size="sm" onClick={() => setConfirming(true)}>
          <LogOut data-icon="inline-start" />
          <Trans>Sign out</Trans>
        </Button>
      }
    >
      {confirming ? (
        <ConfirmDialog
          title={t`Sign out other devices?`}
          description={t`This also disconnects computers paired from them and all pages installed as desktop apps.`}
          error={signOut.error ? errorText(signOut.error, t`Could not continue`) : null}
          busy={signOut.pending}
          onCancel={() => {
            setConfirming(false);
            signOut.reset();
          }}
          onConfirm={() => signOut.run()}
          confirmLabel={<Trans>Sign out</Trans>}
        />
      ) : null}
    </SettingsRow>
  );
}
