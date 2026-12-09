import { useLingui } from "@lingui/react/macro";
import type { TicketPriority } from "@rakazo/contracts";
import {
  TICKET_DESCRIPTION_MAX_LENGTH,
  TICKET_PRIORITIES,
  TICKET_TITLE_MAX_LENGTH,
} from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SheetBar, SheetBarClose, SheetBarConfirm } from "../../components/native/sheet-bar";
import { SettingsGroup, SettingsInputRow } from "../../components/settings/settings-group";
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
  const insets = useSafeAreaInsets();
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

  const canSave = Boolean(title.trim() && resolvedOwner && !create.pending);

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
              label={t`Create`}
              disabled={!canSave}
              busy={create.pending}
              onPress={submit}
            />
          }
        />
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={styles.heading}>
            {t`New ticket`}
          </Text>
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
    note: { fontSize: 15, color: native.secondaryLabel, paddingHorizontal: 4 },
  });
}
