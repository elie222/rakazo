import { useLingui } from "@lingui/react/macro";
import { responseTimeoutChoices } from "@rakazo/core";
import {
  responseTimeoutDefaultLabel,
  responseTimeoutLabel,
  responseTimeoutMinutesLabel,
} from "@rakazo/i18n/models/response-timeout";
import type { Dispatch, SetStateAction } from "react";
import type { MobileMe, MobileModelCredential } from "../../lib/api/mobile-types";
import { errorText } from "../../lib/api/user-error";
import { useSave } from "../../lib/query/query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { SettingsGroup } from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";

const DEFAULT_CHOICE = "default";

/** A response timeout in minutes, or null to follow the level above. */
export function ResponseTimeoutRow({
  value,
  inherited,
  onChange,
  disabled,
}: {
  value: number | null;
  inherited?: number | null;
  onChange: (minutes: number | null) => void;
  disabled?: boolean;
}) {
  return (
    <SettingsGroup>
      <MenuPicker
        label={responseTimeoutLabel()}
        choices={[
          { key: DEFAULT_CHOICE, label: responseTimeoutDefaultLabel(inherited) },
          ...responseTimeoutChoices(value).map((minutes) => ({
            key: String(minutes),
            label: responseTimeoutMinutesLabel(minutes),
          })),
        ]}
        value={value === null ? DEFAULT_CHOICE : String(value)}
        onChange={(key) => {
          const minutes = key === DEFAULT_CHOICE ? null : Number(key);
          if (minutes !== value) onChange(minutes);
        }}
        disabled={disabled}
      />
    </SettingsGroup>
  );
}

/** The response timeout of a saved connection; hidden on servers that predate it. */
export function ConnectionTimeout({
  connection,
  me,
  target,
  setConnections,
  onError,
}: {
  connection: MobileModelCredential;
  me: MobileMe | null;
  target: SettingsTarget;
  setConnections: Dispatch<SetStateAction<MobileModelCredential[]>>;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const change = useSave({
    target,
    save: (minutes: number | null, send) =>
      send("models/saveConnectionTimeout", {
        credentialId: connection.id,
        responseTimeoutMinutes: minutes,
      }),
    onSaved: (_saved, minutes) =>
      setConnections((saved) =>
        saved.map((entry) =>
          entry.id === connection.id
            ? { ...entry, responseTimeoutMinutes: minutes ?? undefined }
            : entry,
        ),
      ),
    onFailed: (error) => onError(errorText(error, t`Could not save response timeout`)),
  });
  if (me?.modelResponseTimeoutMinutes === undefined) return null;
  const shown = change.pending ? change.input : connection.responseTimeoutMinutes;
  return (
    <ResponseTimeoutRow
      value={shown ?? null}
      inherited={me.modelResponseTimeoutMinutes}
      onChange={change.run}
      disabled={change.pending}
    />
  );
}
