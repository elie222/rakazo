import { useLingui } from "@lingui/react/macro";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { TicketFieldEditor } from "../components/board/ticket-field-editor";
import { LoadFailure } from "../components/ui/load-failure";
import { errorText } from "../lib/api/user-error";
import type { TicketFieldChanges } from "../lib/board/ticket-field-edit";
import { fieldDraft, ticketFieldChanges } from "../lib/board/ticket-field-edit";
import { useSideInsets } from "../lib/layout/side-insets";
import { native, useThemedStyles } from "../lib/native/native";
import { useScreenHeader } from "../lib/navigation/screen-header";
import { rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

/** Edits the values of a board ticket's fields, saved together from the header. */
export default function TicketFieldsScreen() {
  const { ticketId } = useLocalSearchParams<{ ticketId: string }>();
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const listRead = rpcQuery("tickets/list", {});
  const list = useScreenQuery(listRead);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const ticket = list.data?.tickets.find((row) => row.id === ticketId);
  const fields = list.data?.fields ?? [];
  const save = useSave({
    save: (changes: TicketFieldChanges, send) =>
      send("tickets/update", { id: ticketId, fields: changes }),
    stale: [listRead.queryKey.slice(0, -1)],
    onSaved: () => router.back(),
    closesScreen: true,
    onFailed: (cause) => Alert.alert(t`Could not save the ticket`, errorText(cause, t`Try again.`)),
  });
  useScreenHeader({
    action: {
      label: t`Save`,
      busy: save.pending,
      disabled: !ticket,
      onPress: () => {
        if (!ticket) return;
        const result = ticketFieldChanges(fields, ticket, drafts);
        if ("error" in result) Alert.alert(result.error);
        else if (Object.keys(result.fields).length === 0) router.back();
        else save.run(result.fields);
      },
    },
  });

  if (!ticket) {
    return (
      <View style={[styles.centered, sideInsets]}>
        {list.error ? (
          <LoadFailure
            message={errorText(list.error, t`Try again.`)}
            onRetry={() => void list.refetch()}
          />
        ) : list.data ? (
          <Text style={styles.message}>{t`No matching tickets`}</Text>
        ) : (
          <ActivityIndicator color={native.secondaryLabel} />
        )}
      </View>
    );
  }
  return (
    <ScrollView
      style={[styles.screen, sideInsets]}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
    >
      {fields.map((field) => (
        <TicketFieldEditor
          key={field.id}
          field={field}
          draft={drafts[field.id] ?? fieldDraft(ticket, field)}
          onChange={(draft) => setDrafts((now) => ({ ...now, [field.id]: draft }))}
        />
      ))}
    </ScrollView>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32, gap: 24 },
    centered: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 32,
      backgroundColor: native.groupedPage,
    },
    message: { color: native.secondaryLabel, fontSize: 17, textAlign: "center" },
  });
}
