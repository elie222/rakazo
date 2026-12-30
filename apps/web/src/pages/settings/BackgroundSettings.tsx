import { Trans, useLingui } from "@lingui/react/macro";
import type { RakazoDesktopBackgroundSettings } from "@rakazo/contracts";
import { toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { SettingsSwitchRow } from "../../components/settings/SettingsRows";
import type { RakazoDesktop } from "../../lib/platform/desktop";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSave } from "../../lib/query/query";
import { useEventListener } from "../../lib/use-event-listener";

/** The choices belong to this computer, not to the signed-in user. */
const BACKGROUND_KEY = ["desktop", "background"] as const;

/** Only the Windows desktop app can start with Windows and stay in the tray. */
export function BackgroundSettings() {
  const bridge = desktopBridge()?.background;
  return bridge ? <DesktopBackgroundSettings bridge={bridge} /> : null;
}

function DesktopBackgroundSettings({
  bridge,
}: {
  bridge: NonNullable<RakazoDesktop["background"]>;
}) {
  const { t } = useLingui();
  const { data: saved, refetch } = useQuery({
    queryKey: BACKGROUND_KEY,
    queryFn: () => bridge.get(),
    refetchOnMount: "always",
  });
  // Task Manager can turn off Start with Windows while this page is open.
  useEventListener(window, "focus", () => void refetch());
  const change = useSave({
    save: async ({
      setting,
      on,
    }: {
      setting: keyof RakazoDesktopBackgroundSettings;
      on: boolean;
    }) => {
      const next = await bridge.set(setting, on);
      if (!next) throw new Error("The desktop app kept its setting.");
      return next;
    },
    write: (next, _input, set) => set(BACKGROUND_KEY, () => next),
    // The bridge's reason is for logs, not the screen.
    onFailed: () => toast.error(t`Could not save`),
  });
  if (!saved) return null;
  const row = (setting: keyof RakazoDesktopBackgroundSettings) => ({
    checked: Boolean(
      change.pending && change.input?.setting === setting ? change.input.on : saved[setting],
    ),
    disabled: change.pending,
    onCheckedChange: (on: boolean) => change.run({ setting, on }),
  });

  return (
    <>
      {saved.startWithWindows === undefined ? null : (
        <SettingsSwitchRow label={<Trans>Start with Windows</Trans>} {...row("startWithWindows")} />
      )}
      <SettingsSwitchRow label={<Trans>Minimize to tray</Trans>} {...row("minimizeToTray")} />
      <SettingsSwitchRow label={<Trans>Close to tray</Trans>} {...row("closeToTray")} />
    </>
  );
}
