import { useLingui } from "@lingui/react/macro";
import type { TicketPriority } from "@rakazo/contracts";
import {
  TICKET_DESCRIPTION_MAX_LENGTH,
  TICKET_PRIORITIES,
  TICKET_TITLE_MAX_LENGTH,
} from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ActivityIndicator, Alert, StyleSheet, Text } from "react-native";
import { FormModalSheet } from "../../components/native/form-modal-sheet";
import { SettingsGroup, SettingsInputRow } from "../../components/settings/settings-group";
import { LoadFailure } from "../../components/ui/load-failure";
import { MenuPicker } from "../../components/ui/menu-picker";
import { errorText } from "../api/user-error";
import { native, useThemedStyles } from "../native/native";
import { formRead, queryClient, rpcQuery, useSave } from "../query/query";

export function NewTicketSheet({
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
  const botsQuery = useQuery({ ...formRead(rpcQuery("bots/list")), enabled: visible }, queryClient);
  const bots = botsQuery.data ?? [];
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assigneeBotId, setAssigneeBotId] = useState("");
  const [priority, setPriority] = useState<TicketPriority>("normal");

  const resolvedOwner =
    assigneeBotId && bots.some((bot) => bot.id === assigneeBotId)
      ? assigneeBotId
      : (bots[0]?.id ?? "");

  useEffect(() => {
    if (!visible) {
      setTitle("");
      setDescription("");
      setPriority("normal");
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
    onFailed: (cause) => Alert.alert(t`Could not create ticket`, errorText(cause, t`Try again.`)),
  });

  const canSave = Boolean(title.trim() && resolvedOwner);

  function submit() {
    const trimmed = title.trim();
    if (!trimmed || !resolvedOwner || create.pending) return;
    create.run({
      title: trimmed,
      ...(description.trim() ? { description: description.trim() } : {}),
      assigneeBotId: resolvedOwner,
      priority,
    });
  }

  return (
    <FormModalSheet
      visible={visible}
      title={t`New ticket`}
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
        <Text style={styles.note}>{t`Create a bot first to assign tickets.`}</Text>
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
    </FormModalSheet>
  );
}

function createStyles() {
  return StyleSheet.create({
    note: { fontSize: 15, color: native.secondaryLabel, paddingHorizontal: 4 },
  });
}
