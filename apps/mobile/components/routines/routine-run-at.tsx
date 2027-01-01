import { useLingui } from "@lingui/react/macro";
import { localizedClock, routineScheduleTimes, wallClock } from "@rakazo/core";
import { useDateLocale, useUiLocale } from "../../lib/i18n/i18n";
import { formatCalendarDay } from "../../lib/native/calendar-day";
import { deviceTimeZone } from "../../lib/routines/routine";
import type { RoutineRunTime } from "../../lib/routines/routine-draft";
import { SettingsDateRow, settingsDateRowAvailable } from "../settings/settings-date-row";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";

/** When a one-time routine runs, in the form that turns it on. */
export function RoutineRunAt({
  value,
  timezone,
  onChange,
}: {
  value: RoutineRunTime;
  timezone: string;
  onChange: (value: RoutineRunTime) => void;
}) {
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const locale = useUiLocale();
  return (
    <SettingsGroup label={t`Run at`} footer={timezone === deviceTimeZone() ? undefined : timezone}>
      {settingsDateRowAvailable() ? (
        <SettingsDateRow
          title={t`Date`}
          day={value.day}
          minimumDay={wallClock(new Date(), timezone).slice(0, 10)}
          onChange={(day) => onChange({ ...value, day })}
        />
      ) : (
        <SettingsRow title={t`Date`} value={formatCalendarDay(value.day, dateLocale)} />
      )}
      <MenuPicker
        label={t`Time of day`}
        value={value.time}
        choices={routineScheduleTimes(value.time).map((time) => ({
          key: time,
          label: localizedClock(time, locale),
        }))}
        onChange={(time) => onChange({ ...value, time })}
      />
    </SettingsGroup>
  );
}
