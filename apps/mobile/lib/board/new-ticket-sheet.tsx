import { useLingui } from "@lingui/react/macro";
import type { TicketField, TicketPriority } from "@rakazo/contracts";
import {
  TICKET_DESCRIPTION_MAX_LENGTH,
  TICKET_PRIORITIES,
  TICKET_TITLE_MAX_LENGTH,
} from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ActivityIndicator, Alert, StyleSheet, Text } from "react-native";
import { TicketFieldEditor } from "../../components/board/ticket-field-editor";
import { FormModalSheet } from "../../components/native/form-modal-sheet";
import { SettingsGroup, SettingsInputRow } from "../../components/settings/settings-group";
import { LoadFailure } from "../../components/ui/load-failure";
import { MenuPicker } from "../../components/ui/menu-picker";
import { errorText } from "../api/user-error";
import { dayOfLocalDate } from "../native/calendar-day";
import { native, useThemedStyles } from "../native/native";
import { formRead, queryClient, rpcQuery, useSave } from "../query/query";
import { fieldDefaultSuggestion } from "./field-form";
import { newTicketFieldValues } from "./ticket-field-edit";

export function NewTicketSheet({
  visible,
  fields,
  onClose,
  onCreated,
}: {
  visible: boolean;
  fields: readonly TicketField[];
  onClose: () => void;
  onCreated: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const botsQuery = useQuery({ ...formRead(rpcQuery("bots/list")), enabled: visible }, queryClient);
  const bots = botsQuery.data ?? [];
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assigneeBotId, setAssigneeBotId] = useState("");
  const [priority, setPriority] = useState<TicketPriority>("normal");
  const [fieldDrafts, setFieldDrafts] = useState<Record<string, string>>({});
  // A required field starts on the value the editor already shows for it.
  const drafts = Object.fromEntries(
    fields.map((field) => [
      field.id,
      fieldDrafts[field.id] ??
        (field.required ? fieldDefaultSuggestion(field, dayOfLocalDate(new Date())) : ""),
    ]),
  );

  const resolvedOwner =
    assigneeBotId && bots.some((bot) => bot.id === assigneeBotId)
      ? assigneeBotId
      : (bots[0]?.id ?? "");

  useEffect(() => {
    if (!visible) {
      setTitle("");
      setDescription("");
      setPriority("normal");
      setFieldDrafts({});
    }
  }, [visible]);

  const priorityLabels: Record<TicketPriority, string> = {
    low: t`Low`,
    normal: t`Normal`,
    high: t`High`,
    urgent: t`Urgent`,
  };

  const create = useSave({
    save: async (
      input: {
        title: string;
        description?: string;
        assigneeBotId: string;
        priority: TicketPriority;
        fields?: Record<string, string | number>;
      },
      send,
    ) => {
      await send("tickets/create", input);
    },
    stale: [rpcQuery("tickets/list", {}).queryKey.slice(0, -1)],
    onSaved: () => {
      onCreated();
      onClose();
    },
    onFailed: (cause) => Alert.alert(t`Could not create task`, errorText(cause, t`Try again.`)),
  });

  const canSave = Boolean(title.trim() && resolvedOwner);

  function submit() {
    const trimmed = title.trim();
    if (!trimmed || !resolvedOwner || create.pending) return;
    const values = newTicketFieldValues(fields, drafts);
    if ("error" in values) {
      Alert.alert(values.error);
      return;
    }
    create.run({
      title: trimmed,
      ...(description.trim() ? { description: description.trim() } : {}),
      assigneeBotId: resolvedOwner,
      priority,
      ...(Object.keys(values.fields).length ? { fields: values.fields } : {}),
    });
  }

  return (
    <FormModalSheet
      visible={visible}
      title={t`New task`}
      confirmLabel={t`Create`}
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
          maxLength={TICKET_TITLE_MAX_LENGTH}
          onChangeText={setTitle}
          placeholder={t`Title`}
          returnKeyType="next"
          value={title}
        />
        <SettingsInputRow
          accessibilityLabel={t`Description`}
          editable={!create.pending}
          maxLength={TICKET_DESCRIPTION_MAX_LENGTH}
          multiline
          onChangeText={setDescription}
          placeholder={t`Description (optional)`}
          value={description}
        />
      </SettingsGroup>
      {botsQuery.isPending && bots.length === 0 ? (
        <ActivityIndicator color={native.secondaryLabel} />
      ) : botsQuery.error && bots.length === 0 ? (
        <LoadFailure
          message={errorText(botsQuery.error, t`Could not load bots.`)}
          onRetry={() => void botsQuery.refetch()}
        />
      ) : bots.length === 0 ? (
        <Text style={styles.note}>{t`Create a bot first to assign tasks.`}</Text>
      ) : (
        <SettingsGroup>
          <MenuPicker
            label={t`Owner`}
            value={resolvedOwner}
            disabled={create.pending}
            choices={bots.map((bot) => ({ key: bot.id, label: bot.name }))}
            onChange={setAssigneeBotId}
          />
          <MenuPicker
            label={t`Priority`}
            value={priority}
            disabled={create.pending}
            choices={TICKET_PRIORITIES.map((value) => ({
              key: value,
              label: priorityLabels[value],
            }))}
            onChange={(value) => setPriority(value as TicketPriority)}
          />
        </SettingsGroup>
      )}
      {fields.map((field) => (
        <TicketFieldEditor
          key={field.id}
          field={field}
          draft={drafts[field.id] ?? ""}
          onChange={(draft) => setFieldDrafts((now) => ({ ...now, [field.id]: draft }))}
        />
      ))}
    </FormModalSheet>
  );
}

function createStyles() {
  return StyleSheet.create({
    note: { fontSize: 15, color: native.secondaryLabel, paddingHorizontal: 4 },
  });
}
