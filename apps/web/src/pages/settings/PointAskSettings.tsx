import { Trans, useLingui } from "@lingui/react/macro";
import type { RakazoDesktopPointAskPrefs } from "@rakazo/contracts";
import { POINT_ASK_EVENT, POINT_ASK_PID, pointAskChord } from "@rakazo/contracts";
import { Button, toast } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { CopyButton } from "../../components/CopyButton";
import { useThisComputer } from "../../components/computers/ComputerDeviceSettings";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSwitchRow,
} from "../../components/settings/SettingsRows";
import type { RakazoDesktop } from "../../lib/platform/desktop";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSave, useSpaceQueries } from "../../lib/query/query";

import { keyLabels, POINT_SETTINGS_KEY, PointShortcut } from "./PointShortcut";

function luaString(text: string) {
  return `"${text.replace(/[\\"]/g, "\\$&")}"`;
}

export function bindLines(accelerator: string, command: string) {
  const { mods, key: xkb, sway } = pointAskChord(accelerator);
  const upper = [...mods.map((mod) => mod.toUpperCase()), xkb.toUpperCase()];
  const chord = upper.join(" + ");
  const keys = `${upper.slice(0, -1).join(" ")}, ${xkb}`;
  return [
    {
      name: "Hyprland",
      line: `hl.bind("${chord}", function() local f = ${POINT_ASK_PID} and io.open("/proc/" .. ${POINT_ASK_PID} .. "/stat") if f then f:close() hl.dispatch(hl.dsp.event("${POINT_ASK_EVENT}")) else hl.dispatch(hl.dsp.exec_cmd(${luaString(command)})) end end)`,
    },
    { name: "Hyprland", line: `bind = ${keys}, exec, ${command}` },
    { name: "Sway", line: `bindsym ${sway} exec ${command}` },
  ];
}

type SetupProps = {
  onSectionChange?: (section: "voice" | "computer") => void;
  callsEnabled?: boolean;
};

export function PointAskSettings(props: SetupProps) {
  const desktop = desktopBridge();
  const bridge = desktop?.pointAskSettings;
  return desktop && bridge ? (
    <DesktopPointAskSettings bridge={bridge} apple={desktop.platform === "darwin"}>
      {props.callsEnabled &&
      props.onSectionChange &&
      (desktop.platform === "darwin" || desktop.platform === "win32") ? (
        <LiveSetup open={props.onSectionChange} />
      ) : null}
    </DesktopPointAskSettings>
  ) : null;
}

function LiveSetup({ open }: { open: NonNullable<SetupProps["onSectionChange"]> }) {
  const { thisComputer } = useThisComputer();
  const voice = useQuery(useSpaceQueries().voice.status.queryOptions()).data;
  if (!thisComputer || (thisComputer.allowed && !voice)) return null;
  const needsComputer = !thisComputer.allowed;
  const needsVoice = !voice?.ready || !voice.realtime;
  return (
    <SettingsRow
      label={<Trans>Live control</Trans>}
      description={
        needsComputer ? (
          <Trans>To control an app by voice, let bots use this computer.</Trans>
        ) : needsVoice ? (
          <Trans>Choose a voice provider that supports live calls.</Trans>
        ) : (
          <Trans>
            First ask your bot to read the app in a private chat. Then pick one control and choose
            Live.
          </Trans>
        )
      }
      control={
        needsComputer || needsVoice ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => open(needsComputer ? "computer" : "voice")}
          >
            {needsComputer ? <Trans>Computer settings</Trans> : <Trans>Voice settings</Trans>}
          </Button>
        ) : null
      }
    />
  );
}

function DesktopPointAskSettings({
  children,
  bridge,
  apple,
}: {
  children: React.ReactNode;
  bridge: NonNullable<RakazoDesktop["pointAskSettings"]>;
  apple: boolean;
}) {
  const { t } = useLingui();
  const queryClient = useQueryClient();

  const { data: saved } = useQuery({ queryKey: POINT_SETTINGS_KEY, queryFn: () => bridge.get() });
  const change = useSave({
    save: async (prefs: RakazoDesktopPointAskPrefs) => {
      const next = await bridge.set(prefs);
      if (!next) throw new Error("The desktop app kept its shortcut.");
      return next;
    },
    onSaved: (next) => queryClient.setQueryData(POINT_SETTINGS_KEY, next),
    onFailed: () => toast.error(t`Couldn't use that shortcut. Another app may have it.`),
  });
  if (!saved) return null;
  const shown = change.pending && change.input ? { ...saved, ...change.input } : saved;
  const save = (patch: Partial<RakazoDesktopPointAskPrefs>) => {
    const { shortcut, accelerator, tray } = { ...shown, ...patch };
    change.run({ shortcut, accelerator, tray });
  };
  const keys = keyLabels(shown.accelerator, apple);

  return (
    <SettingsGroup title={<Trans>Point and Ask</Trans>} data-testid="point-ask-settings">
      <SettingsSwitchRow
        label={apple ? <Trans>Show in the menu bar</Trans> : <Trans>Show in the tray menu</Trans>}
        description={
          shown.tray ? (
            apple ? (
              <Trans>Click the Rakazo icon near the clock and choose Point and Ask.</Trans>
            ) : (
              <Trans>Choose Point and Ask from the Rakazo tray icon.</Trans>
            )
          ) : undefined
        }
        checked={shown.tray}
        disabled={change.pending}
        onCheckedChange={(tray) => save({ tray })}
        data-testid="point-ask-tray-toggle"
      />
      <SettingsSwitchRow
        label={<Trans>Keyboard shortcut</Trans>}
        description={
          !shown.shortcut ? (
            keys.join(" + ")
          ) : saved.shortcut && !saved.registered ? (
            <Trans>This desktop didn't take the shortcut. Add it in your system settings.</Trans>
          ) : undefined
        }
        checked={shown.shortcut}
        disabled={change.pending}
        onCheckedChange={(shortcut) => save({ shortcut })}
        data-testid="point-ask-shortcut-toggle"
      />
      {shown.shortcut && (
        <SettingsRow
          label={<Trans>Shortcut keys</Trans>}
          control={
            <PointShortcut
              apple={apple}
              accelerator={shown.accelerator}
              pending={change.pending}
              onChange={(accelerator) => save({ accelerator })}
            />
          }
        />
      )}
      {children}
      {saved.command ? (
        <SettingsRow
          label={<Trans>Bind it in your desktop</Trans>}
          description={
            <Trans>
              If the shortcut doesn't work on Wayland, have your desktop run this command. On GNOME,
              add it under Settings, Keyboard, Custom shortcuts.
            </Trans>
          }
        >
          <ul className="mt-2 flex flex-col gap-1.5">
            {[
              { name: t`Command`, line: saved.command },
              ...bindLines(shown.accelerator, saved.command),
            ].map(({ name, line }) => (
              <li key={line} className="flex min-w-0 items-center gap-2">
                <span className="w-20 shrink-0 text-body-sm text-muted-foreground">{name}</span>
                <code className="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1 font-mono text-body-sm">
                  {line}
                </code>
                <CopyButton text={line} iconOnly />
              </li>
            ))}
          </ul>
        </SettingsRow>
      ) : null}
    </SettingsGroup>
  );
}
