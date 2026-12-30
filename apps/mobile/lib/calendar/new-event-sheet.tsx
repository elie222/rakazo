import { useLingui } from "@lingui/react/macro";
import { useEffect, useMemo, useState } from "react";
import { Alert } from "react-native";
import { FormModalSheet } from "../../components/native/form-modal-sheet";
import {
  SettingsDateRow,
  settingsDateRowAvailable,
} from "../../components/settings/settings-date-row";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsSwitch,
} from "../../components/settings/settings-group";
import { MenuPicker } from "../../components/ui/menu-picker";
import { errorText } from "../api/user-error";
import { useDateLocale } from "../i18n/i18n";
import { rpcQuery, useSave } from "../query/query";
import { buildStartsAtIso, defaultEventSlot } from "./calendar-event-draft";

export function NewCalendarEventSheet({
  visible,
  onClose,
  onCreated,
}: {
  visible: boolean;
  onClose: () => void;
  onCreated: (startsAt: string) => void;
}) {
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [day, setDay] = useState(() => defaultEventSlot().day);
  const [time, setTime] = useState(() => defaultEventSlot().time);
  const [allDay, setAllDay] = useState(false);

  useEffect(() => {
    if (visible) {
      const slot = defaultEventSlot();
      setTitle("");
      setNotes("");
      setDay(slot.day);
      setTime(slot.time);
      setAllDay(false);
    }
  }, [visible]);

  const timeChoices = useMemo(() => {
    const items: Array<{ key: string; label: string }> = [];
    for (let hour = 0; hour < 24; hour++) {
      for (const minute of [0, 30]) {
        const key = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
        const sample = new Date(2026, 0, 1, hour, minute);
        items.push({
          key,
          label: sample.toLocaleTimeString(dateLocale, { hour: "numeric", minute: "2-digit" }),
        });
      }
    }
    return items;
  }, [dateLocale]);

  const create = useSave({
    save: async (
      input: { title: string; startsAt: string; allDay: boolean; notes?: string },
      send,
    ) => {
      await send("calendar/createEntry", input);
      return input.startsAt;
    },
    stale: [rpcQuery("calendar/range", { from: "", to: "" }).queryKey.slice(0, -1)],
    onSaved: (savedStartsAt) => {
      onCreated(savedStartsAt);
      onClose();
    },
    onFailed: (cause) => Alert.alert(t`Could not create event`, errorText(cause, t`Try again.`)),
  });

  const startsAt = buildStartsAtIso(day, time, allDay);
  const canSave = Boolean(title.trim() && startsAt);

  function submit() {
    const trimmed = title.trim();
    if (!trimmed || !startsAt || create.pending) return;
    create.run({
      title: trimmed,
      startsAt,
      allDay,
      ...(notes.trim() ? { notes: notes.trim() } : {}),
    });
  }

  const datePickerAvailable = settingsDateRowAvailable();

  return (
    <FormModalSheet
      visible={visible}
      title={t`New event`}
      confirmLabel={t`Add`}
      canConfirm={canSave}
      busy={create.pending}
      onClose={onClose}
      onConfirm={submit}
    >
      <SettingsGroup>
        <SettingsInputRow
          accessibilityLabel={t`Title`}
          autoFocus
          editable={!create.pending}
          maxLength={200}
          onChangeText={setTitle}
          placeholder={t`Title`}
          returnKeyType="next"
          value={title}
        />
        <SettingsInputRow
          accessibilityLabel={t`Notes`}
          editable={!create.pending}
          maxLength={4000}
          multiline
          onChangeText={setNotes}
          placeholder={t`Notes (optional)`}
          value={notes}
        />
      </SettingsGroup>
      <SettingsGroup>
        <SettingsSwitch
          label={t`All day`}
          value={allDay}
          disabled={create.pending}
          onChange={setAllDay}
        />
        {datePickerAvailable ? (
          <SettingsDateRow title={t`Date`} day={day} onChange={setDay} />
        ) : (
          <SettingsInputRow
            accessibilityLabel={t`Date`}
            editable={!create.pending}
            placeholder="YYYY-MM-DD"
            value={day}
            onChangeText={setDay}
          />
        )}
        {!allDay ? (
          <MenuPicker
            label={t`Time`}
            value={time}
            disabled={create.pending}
            choices={timeChoices}
            onChange={setTime}
          />
        ) : null}
      </SettingsGroup>
    </FormModalSheet>
  );
}
