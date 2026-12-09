import { useLingui } from "@lingui/react/macro";
import { useEffect, useMemo, useState } from "react";
import { Alert, Modal, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SheetBar, SheetBarClose, SheetBarConfirm } from "../../components/native/sheet-bar";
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
import { dayOfLocalDate, localDateOfDay } from "../native/calendar-day";
import { native, useThemedStyles } from "../native/native";
import { useSave } from "../query/query";

function nextHourSlot(): string {
  const now = new Date();
  const hour = (now.getHours() + 1) % 24;
  return `${String(hour).padStart(2, "0")}:00`;
}

function buildStartsAtIso(day: string, time: string, allDay: boolean): string | null {
  const base = localDateOfDay(day);
  if (Number.isNaN(base.getTime())) return null;
  if (allDay) {
    base.setHours(0, 0, 0, 0);
    return base.toISOString();
  }
  const [rawHour, rawMinute] = time.split(":");
  const hour = Number(rawHour);
  const minute = Number(rawMinute);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  base.setHours(hour, minute, 0, 0);
  return base.toISOString();
}

export function NewCalendarEventSheet({
  visible,
  onClose,
  onCreated,
}: {
  visible: boolean;
  onClose: () => void;
  onCreated: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [day, setDay] = useState(() => dayOfLocalDate(new Date()));
  const [time, setTime] = useState(() => nextHourSlot());
  const [allDay, setAllDay] = useState(false);

  useEffect(() => {
    if (visible) {
      setTitle("");
      setNotes("");
      setDay(dayOfLocalDate(new Date()));
      setTime(nextHourSlot());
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
          label: sample.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
        });
      }
    }
    return items;
  }, []);

  const create = useSave({
    save: async (
      input: { title: string; startsAt: string; allDay: boolean; notes?: string },
      send,
    ) => {
      await send("calendar/createEntry", input);
    },
    stale: [["calendar/range"]],
    onSaved: () => {
      onCreated();
      onClose();
    },
    onFailed: (cause) => Alert.alert(t`Could not create event`, errorText(cause, t`Try again.`)),
  });

  const startsAt = buildStartsAtIso(day, time, allDay);
  const canSave = Boolean(title.trim() && startsAt && !create.pending);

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
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        accessibilityViewIsModal
        style={[
          styles.sheet,
          {
            paddingTop: Platform.OS === "ios" ? 4 : insets.top + 4,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        <SheetBar
          leading={<SheetBarClose label={t`Cancel`} disabled={create.pending} onPress={onClose} />}
          trailing={
            <SheetBarConfirm
              label={t`Add`}
              disabled={!canSave}
              busy={create.pending}
              onPress={submit}
            />
          }
        />
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={styles.heading}>
            {t`New event`}
          </Text>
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
        </ScrollView>
      </View>
    </Modal>
  );
}

function createStyles() {
  return StyleSheet.create({
    sheet: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingBottom: 32, gap: 16 },
    heading: {
      fontSize: 22,
      fontWeight: "600",
      color: native.label,
      paddingHorizontal: 4,
      paddingTop: 4,
    },
  });
}
