import { useLingui } from "@lingui/react/macro";
import type { TicketListScope, TicketStatus } from "@rakazo/contracts";
import { TICKET_LIST_SCOPES, ticketInScope } from "@rakazo/contracts";
import { useIsFocused, useRouter } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, StyleSheet, Text, View } from "react-native";
import { BoardOptionsMenu } from "../components/board/board-options-menu";
import { NativeActionButton } from "../components/native/native-action-button";
import { LoadFailure } from "../components/ui/load-failure";
import { useSpaceChanges } from "../lib/api/roster-signals";
import { errorText } from "../lib/api/user-error";
import { boardSections, ticketFieldSummary } from "../lib/board/board";
import { BoardList } from "../lib/board/board-list";
import { useDateLocale } from "../lib/i18n/i18n";
import { useSideInsets } from "../lib/layout/side-insets";
import { native, useThemedStyles } from "../lib/native/native";
import { useScreenHeader } from "../lib/navigation/screen-header";
import { queryClient, refreshRpcQueries, rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";
import { useBackToSettings } from "../lib/settings/back-to-settings";

export default function BoardScreen() {
  useBackToSettings();
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const [refreshingEmpty, setRefreshingEmpty] = useState(false);
  const router = useRouter();
  const dateLocale = useDateLocale();
  const [scope, setScope] = useState<TicketListScope>("board");
  const [groupBy, setGroupBy] = useState<string[]>([]);
  const listRead = rpcQuery("tickets/list", scope === "board" ? {} : { scope });
  const list = useScreenQuery(listRead);
  const change = useSave({
    save: async (
      change: { id: string } & ({ status: TicketStatus } | { archived: boolean }),
      send,
    ) => {
      const before = queryClient
        .getQueryData(listRead.queryKey)
        ?.tickets.find((ticket) => ticket.id === change.id);
      const updated =
        "status" in change
          ? await send("tickets/move", change)
          : await send("tickets/update", change);
      queryClient.setQueryData(listRead.queryKey, (current) =>
        before && current?.tickets.includes(before)
          ? {
              ...current,
              tickets: [
                ...(ticketInScope(updated, scope) ? [updated] : []),
                ...current.tickets.filter((row) => row.id !== updated.id),
              ],
            }
          : undefined,
      );
    },
    stale: [listRead.queryKey.slice(0, -1)],
    onFailed: (cause, input) =>
      Alert.alert(
        "status" in input
          ? t`Could not move the ticket`
          : input.archived
            ? t`Could not archive the ticket`
            : t`Could not restore the ticket`,
        errorText(cause, t`Try again.`),
      ),
  });
  useSpaceChanges("board", () => refreshRpcQueries("tickets/list"), useIsFocused());
  const labels = {
    board: t`All on board`,
    open: t`Open tickets`,
    archived: t`Archived`,
  };
  const fields = list.data?.fields ?? [];
  const grouped = groupBy.filter((id) => fields.some((field) => field.id === id));
  useScreenHeader({
    action: {
      kind: "menu",
      label: t`Board options`,
      symbol: "line.3.horizontal.decrease",
      items: [
        ...TICKET_LIST_SCOPES.map((value) => ({
          id: `scope:${value}`,
          label: labels[value],
          selected: value === scope,
        })),
        ...fields.map(({ id, name }) => ({
          id: `group:${id}`,
          label: t`Group by ${name}`,
          selected: grouped.includes(id),
        })),
        { id: "fields", label: t`Board fields` },
      ],
      onSelect: (id) => {
        const nextScope = TICKET_LIST_SCOPES.find((value) => id === `scope:${value}`);
        const field = fields.find((candidate) => id === `group:${candidate.id}`);
        if (nextScope) setScope(nextScope);
        else if (id === "fields") router.push("/board-fields");
        else if (field)
          setGroupBy(
            grouped.includes(field.id)
              ? grouped.filter((item) => item !== field.id)
              : [...grouped, field.id],
          );
      },
      Fallback: BoardOptionsMenu,
    },
  });
  // Older servers ignore the scope, and omit archivedAt on all their tickets.
  const tickets = list.data?.tickets.filter((ticket) => ticketInScope(ticket, scope));
  const error = list.error ? errorText(list.error, t`Try again.`) : "";

  if (!tickets || tickets.length === 0) {
    const loading = !tickets && (list.isFetching || !list.error);
    async function refreshEmpty() {
      setRefreshingEmpty(true);
      try {
        await list.refetch({ cancelRefetch: false });
      } finally {
        setRefreshingEmpty(false);
      }
    }
    return (
      <View style={[styles.centered, sideInsets]}>
        {loading ? (
          <ActivityIndicator color={native.secondaryLabel} />
        ) : error ? (
          <LoadFailure message={error} onRetry={() => void list.refetch()} />
        ) : (
          <View style={styles.empty}>
            <Text style={styles.message}>
              {scope === "board" ? t`No tickets yet.` : t`No matching tickets`}
            </Text>
            <NativeActionButton
              label={t`Refresh`}
              busy={refreshingEmpty}
              fill={false}
              prominence="secondary"
              onPress={() => void refreshEmpty()}
            />
          </View>
        )}
      </View>
    );
  }
  return (
    <BoardList
      sections={boardSections(tickets, { fields, groupBy: grouped, locale: dateLocale })}
      summary={(ticket) =>
        ticketFieldSummary(
          ticket,
          fields.filter((field) => !grouped.includes(field.id)),
          dateLocale,
        )
      }
      error={error}
      refreshFailures={list.errorUpdateCount}
      moving={change.pending}
      onMove={(ticket, status) => change.run({ id: ticket.id, status })}
      onArchive={(ticket) => change.run({ id: ticket.id, archived: !ticket.archivedAt })}
      onEditFields={
        fields.length
          ? (ticket) => router.push({ pathname: "/ticket-fields", params: { ticketId: ticket.id } })
          : undefined
      }
      onRefresh={async () => {
        await list.refetch();
      }}
    />
  );
}

function createStyles() {
  return StyleSheet.create({
    centered: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 32,
      backgroundColor: native.groupedPage,
    },
    empty: { alignItems: "center", gap: 8 },
    message: { color: native.secondaryLabel, fontSize: 17, textAlign: "center" },
  });
}
