import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useEffect } from "react";
import { Alert } from "react-native";
import { useAppForeground } from "../../lib/platform/app-foreground";
import {
  refreshTailscaleStatus,
  setTailscaleLogUpload,
  signInToTailscale,
  signOutOfTailscale,
  startTailscale,
  stopTailscale,
  useTailscaleStatus,
} from "../../lib/tailscale/tailscale";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "./settings-group";

/** Built-in Tailscale, in Settings and on the server screen. Hidden where it is unsupported. */
export function TailscaleSettings({ disabled }: { disabled?: boolean }) {
  const { t } = useLingui();
  const status = useTailscaleStatus();
  const foreground = useAppForeground();

  useEffect(() => {
    if (foreground) refreshTailscaleStatus();
  }, [foreground]);

  if (status.state === "unsupported") return null;
  const logUpload = status.logUpload ?? true;

  // The native side serializes these and ignores a repeat, so a double tap is harmless.
  const run = (label: string, action: () => Promise<void>) => void bestEffort(label, action());

  function confirmSignOut() {
    Alert.alert(t`Sign out of Tailscale?`, t`This phone leaves your tailnet.`, [
      { text: t`Cancel`, style: "cancel" },
      {
        text: t`Sign out`,
        style: "destructive",
        onPress: () => run("Tailscale sign-out", signOutOfTailscale),
      },
    ]);
  }

  const detail = (() => {
    switch (status.state) {
      case "starting":
        return t`Connecting…`;
      case "needsLogin":
        return t`Sign in to finish`;
      case "needsApproval":
        return t`Waiting for your tailnet admin to approve this device`;
      case "connected":
        return status.deviceName
          ? t`Connected as ${ph({ device: status.deviceName })}`
          : t`Connected`;
      default:
        return undefined;
    }
  })();
  return (
    <SettingsGroup
      label="Tailscale"
      footer={
        logUpload
          ? t`Rakazo joins your tailnet as its own device, without the Tailscale app. It sends Tailscale diagnostic logs: connection events, network addresses and errors, never your messages.`
          : t`Rakazo joins your tailnet as its own device, without the Tailscale app. It sends Tailscale no diagnostic logs, so Tailscale support can’t look into problems with this device.`
      }
    >
      <SettingsSwitch
        label={t`Connect with Tailscale`}
        detail={detail}
        value={status.state !== "off"}
        disabled={disabled}
        onChange={(on) =>
          run(on ? "Tailscale start" : "Tailscale stop", on ? startTailscale : stopTailscale)
        }
      />
      {status.state === "needsLogin" ? (
        <SettingsRow
          accessibilityRole="button"
          title={t`Sign in to Tailscale`}
          tinted
          onPress={signInToTailscale}
        />
      ) : null}
      {status.state === "connected" || status.state === "needsApproval" ? (
        <SettingsRow
          accessibilityRole="button"
          title={t`Sign out`}
          destructive
          onPress={confirmSignOut}
        />
      ) : null}
      <SettingsSwitch
        label={t`Send diagnostic logs to Tailscale`}
        value={logUpload}
        disabled={disabled}
        onChange={(on) => run("Tailscale log upload", () => setTailscaleLogUpload(on))}
      />
    </SettingsGroup>
  );
}
