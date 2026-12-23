import { useLingui } from "@lingui/react/macro";
import type { BoardSuggestionSetupProps } from "@rakazo/chat-ui/board-suggestions";
import { useBoardSuggestionEdit, useBoardSuggestionSetup } from "@rakazo/chat-ui/board-suggestions";
import type {
  BoardSuggestion,
  BoardSuggestionConfig,
  BoardSuggestionResolve,
  Bot,
  TicketPriority,
} from "@rakazo/contracts";
import { TICKET_PRIORITIES } from "@rakazo/contracts";
import { useIsFocused } from "expo-router";
import { useState } from "react";
import { Alert, Linking, ScrollView, StyleSheet, Text } from "react-native";
import { FormModalSheet } from "../../components/native/form-modal-sheet";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../../components/settings/settings-group";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { MenuPicker } from "../../components/ui/menu-picker";
import { useSpaceChanges } from "../api/roster-signals";
import { errorText } from "../api/user-error";
import { native, useThemedStyles } from "../native/native";
import { refreshRpcQueries, rpcQuery, useSave } from "../query/query";
import { useScreenQuery } from "../query/screen-query";

export function BoardSuggestions() {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const config = useScreenQuery(rpcQuery("boards/suggestionConfig"));
  const list = useScreenQuery(rpcQuery("boards/suggestions"));
  const bots = useScreenQuery(rpcQuery("bots/list"));
  const connections = useScreenQuery(rpcQuery("connections/list"));
  const [editing, setEditing] = useState<BoardSuggestion | null>(null);
  const priorities: Record<TicketPriority, string> = {
    low: t`Low`,
    normal: t`Normal`,
    high: t`High`,
    urgent: t`Urgent`,
  };
  const resolve = useSave({
    save: (input: BoardSuggestionResolve, send) => send("boards/resolveSuggestion", input),
    stale: [
      rpcQuery("boards/suggestions").queryKey,
      rpcQuery("tickets/list", {}).queryKey.slice(0, -1),
    ],
    onSaved: () => setEditing(null),
    onFailed: (cause) =>
      Alert.alert(t`Could not update suggestion`, errorText(cause, t`Try again.`)),
  });
  useSpaceChanges(
    "board",
    () => {
      void refreshRpcQueries("boards/suggestions");
      void refreshRpcQueries("boards/suggestionConfig");
    },
    useIsFocused(),
  );
  const failure = config.error ?? list.error ?? bots.error ?? connections.error;
  if (failure)
    return (
      <LoadFailure
        centered
        message={errorText(failure, t`Try again.`)}
        onRetry={() =>
          void Promise.all([
            config.refetch(),
            list.refetch(),
            bots.refetch(),
            connections.refetch(),
          ])
        }
      />
    );
  if (config.isPending || list.isPending || bots.isPending || connections.isPending)
    return <LoadingIndicator />;
  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
    >
      <Setup
        key={JSON.stringify(config.data)}
        saved={config.data ?? null}
        bots={bots.data ?? []}
        connections={connections.data ?? []}
      />
      <Text
        style={styles.note}
      >{t`Suggestions are private to you. Accepting shares a task with this Space’s Board.`}</Text>
      {!list.data?.length ? (
        <Text style={styles.note}>{t`No suggestions yet`}</Text>
      ) : (
        list.data.map((suggestion) => (
          <SettingsGroup key={suggestion.id} label={suggestion.title}>
            <Text style={styles.description}>{suggestion.description}</Text>
            <Text style={styles.note}>{suggestion.reason}</Text>
            <SettingsRow title={t`Priority`} value={priorities[suggestion.priority]} />
            <SettingsRow
              title={t`Source`}
              detail={suggestion.sourceLabel}
              chevron={suggestion.sourceUrl ? "right" : undefined}
              onPress={
                suggestion.sourceUrl
                  ? () => {
                      void Linking.openURL(suggestion.sourceUrl!).catch(() =>
                        Alert.alert(t`Could not open link`),
                      );
                    }
                  : undefined
              }
            />
            {suggestion.dueAt ? (
              <SettingsRow title={t`Due`} detail={new Date(suggestion.dueAt).toLocaleString()} />
            ) : null}
            <SettingsRow
              title={t`Accept`}
              prominent
              disabled={resolve.pending}
              onPress={() => resolve.run({ id: suggestion.id, action: "accept" })}
            />
            <SettingsRow
              title={t`Edit & accept`}
              disabled={resolve.pending}
              onPress={() => setEditing(suggestion)}
            />
            <SettingsRow
              title={t`Snooze 1 day`}
              disabled={resolve.pending}
              onPress={() => resolve.run({ id: suggestion.id, action: "snooze", hours: 24 })}
            />
            <SettingsRow
              title={t`Dismiss`}
              disabled={resolve.pending}
              onPress={() => resolve.run({ id: suggestion.id, action: "dismiss" })}
            />
          </SettingsGroup>
        ))
      )}
      {editing ? (
        <Edit
          key={editing.id}
          suggestion={editing}
          bots={bots.data ?? []}
          pending={resolve.pending}
          onClose={() => setEditing(null)}
          onAccept={resolve.run}
        />
      ) : null}
    </ScrollView>
  );
}

function Setup(props: BoardSuggestionSetupProps) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const setup = useBoardSuggestionSetup(props);
  const save = useSave({
    save: (input: BoardSuggestionConfig, send) => send("boards/configureSuggestions", input),
    stale: [rpcQuery("boards/suggestionConfig").queryKey],
    onFailed: (cause) =>
      Alert.alert(t`Could not configure suggestions`, errorText(cause, t`Try again.`)),
  });
  return (
    <>
      <Text
        style={styles.note}
      >{t`A private bot checks unfinished work and selected read-only connected sources once a day, using your model allowance.`}</Text>
      <SettingsGroup label={t`Daily suggestions`}>
        {setup.privateBots.length > 0 ? (
          <MenuPicker
            label={t`Bot`}
            value={setup.botId}
            choices={setup.privateBots.map((bot) => ({ key: bot.id, label: bot.name }))}
            onChange={setup.setBot}
          />
        ) : (
          <SettingsRow title={t`Choose a bot with private conversations to enable suggestions.`} />
        )}
        {setup.available.map((connection) => (
          <SettingsSwitch
            key={connection.id}
            label={connection.displayName}
            value={setup.connectionIds.includes(connection.id)}
            onChange={(checked) => setup.toggleConnection(connection.id, checked)}
          />
        ))}
        <SettingsRow
          title={props.saved?.enabled ? t`Save sources` : t`Enable suggestions`}
          prominent
          disabled={save.pending || !setup.canEnable}
          onPress={() => save.run(setup.input)}
        />
        {props.saved?.enabled ? (
          <SettingsRow
            title={t`Pause`}
            disabled={save.pending}
            onPress={() => save.run({ ...setup.input, enabled: false })}
          />
        ) : null}
      </SettingsGroup>
    </>
  );
}

function Edit({
  suggestion,
  bots,
  pending,
  onClose,
  onAccept,
}: {
  suggestion: BoardSuggestion;
  bots: Bot[];
  pending: boolean;
  onClose: () => void;
  onAccept: (input: BoardSuggestionResolve) => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const {
    title,
    setTitle,
    description,
    setDescription,
    owner,
    setOwner,
    priority,
    setPriority,
    ownerBots,
    canAccept,
    input,
  } = useBoardSuggestionEdit(suggestion, bots);
  const priorities: Record<TicketPriority, string> = {
    low: t`Low`,
    normal: t`Normal`,
    high: t`High`,
    urgent: t`Urgent`,
  };
  return (
    <FormModalSheet
      visible
      title={t`Edit suggestion`}
      confirmLabel={t`Accept task`}
      canConfirm={canAccept}
      busy={pending}
      onClose={onClose}
      onConfirm={() => onAccept(input)}
    >
      <SettingsGroup>
        <SettingsInputRow
          accessibilityLabel={t`Title`}
          placeholder={t`Title`}
          value={title}
          onChangeText={setTitle}
          maxLength={200}
        />
        <SettingsInputRow
          accessibilityLabel={t`Description`}
          placeholder={t`Description`}
          value={description}
          onChangeText={setDescription}
          maxLength={3000}
          multiline
        />
        <MenuPicker
          label={t`Owner`}
          value={owner}
          choices={[
            { key: "", label: t`Unassigned` },
            ...ownerBots.map((bot) => ({ key: bot.id, label: bot.name })),
          ]}
          onChange={setOwner}
        />
        <MenuPicker
          label={t`Priority`}
          value={priority}
          choices={TICKET_PRIORITIES.map((key) => ({ key, label: priorities[key] }))}
          onChange={(value) => setPriority(value as TicketPriority)}
        />
      </SettingsGroup>
      <Text
        style={styles.note}
      >{t`Accepting shares this task with the Space. Choosing a bot starts its work.`}</Text>
    </FormModalSheet>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { padding: 16, gap: 16 },
    note: { color: native.secondaryLabel, fontSize: 14, paddingHorizontal: 12, paddingVertical: 5 },
    description: { color: native.label, fontSize: 16, padding: 12 },
  });
}
