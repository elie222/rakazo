import { useLingui } from "@lingui/react/macro";
import type { TicketListScope, TicketStatus } from "@rakazo/contracts";
import { TICKET_LIST_SCOPES, ticketInScope } from "@rakazo/contracts";
import { useIsFocused } from "expo-router";
import { useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { AskBotButton } from "../components/bots/ask-bot-button";
import {
  HeaderAddButtonFallback,
  HeaderFilterMenuFallback,
} from "../components/native/header-filter-menu";
import { NativeActionButton } from "../components/native/native-action-button";
import { EmptyState } from "../components/ui/empty-state";
import { LoadFailure } from "../components/ui/load-failure";
import { LoadingIndicator } from "../components/ui/loading-indicator";
import { useSpaceChanges } from "../lib/api/roster-signals";
import { errorText } from "../lib/api/user-error";
import { boardSections } from "../lib/board/board";
import { BoardList } from "../lib/board/board-list";
import { NewTicketSheet } from "../lib/board/new-ticket-sheet";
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
  const [scope, setScope] = useState<TicketListScope>("board");
  const [creating, setCreating] = useState(false);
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
  const labels: Record<TicketListScope, string> = {
    board: t`All tickets`,
    open: t`Open tickets`,
    archived: t`Archived`,
  };
  useScreenHeader({
    title: scope === "board" ? t`Board` : labels[scope],
    actions: [
      {
        kind: "menu",
        label: t`Filter tickets`,
        symbol:
          scope === "board"
            ? "line.3.horizontal.decrease.circle"
            : "line.3.horizontal.decrease.circle.fill",
        items: TICKET_LIST_SCOPES.map((value) => ({
          id: value,
          label: labels[value],
          selected: scope === value,
        })),
        onSelect: (id) => {
          const next = TICKET_LIST_SCOPES.find((value) => value === id);
          if (next) setScope(next);
        },
        Fallback: HeaderFilterMenuFallback,
      },
      {
        kind: "icon",
        label: t`New ticket`,
        symbol: "plus",
        onPress: () => setCreating(true),
        Fallback: HeaderAddButtonFallback,
      },
    ],
  });
  // Older servers ignore the scope, and omit archivedAt on all their tickets.
  const tickets = list.data?.tickets.filter((ticket) => ticketInScope(ticket, scope));
  const error = list.error ? errorText(list.error, t`Try again.`) : "";

  async function refreshEmpty() {
    setRefreshingEmpty(true);
    try {
      await list.refetch({ cancelRefetch: false });
    } finally {
      setRefreshingEmpty(false);
    }
  }

  const content =
    !tickets || tickets.length === 0 ? (
      <View style={[styles.centered, sideInsets]}>
        {!tickets && (list.isFetching || !list.error) ? (
          <LoadingIndicator />
        ) : error ? (
          <LoadFailure message={error} centered onRetry={() => void list.refetch()} />
        ) : (
          <EmptyState
            message={scope === "board" ? t`No tickets yet.` : t`No matching tickets`}
            action={
              scope === "board"
                ? { label: t`New ticket`, prominence: "primary", onPress: () => setCreating(true) }
                : { label: t`Show all tickets`, onPress: () => setScope("board") }
            }
          >
            {scope === "board" ? (
              <AskBotButton
                conversationMode="shared"
                prompt={t`Create a ticket on the board for `}
              />
            ) : null}
            <NativeActionButton
              label={t`Refresh`}
              busy={refreshingEmpty}
              fill={false}
              prominence="secondary"
              onPress={() => void refreshEmpty()}
            />
          </EmptyState>
        )}
      </View>
    ) : (
      <BoardList
        sections={boardSections(tickets)}
        error={error}
        refreshFailures={list.errorUpdateCount}
        moving={change.pending}
        onMove={(ticket, status) => change.run({ id: ticket.id, status })}
        onArchive={(ticket) => change.run({ id: ticket.id, archived: !ticket.archivedAt })}
        onRefresh={async () => {
          await list.refetch();
        }}
      />
    );

  return (
    <>
      {content}
      <NewTicketSheet
        visible={creating}
        onClose={() => setCreating(false)}
        onCreated={() => {
          if (scope === "archived") setScope("board");
          void refreshRpcQueries("tickets/list");
        }}
      />
    </>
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
    empty: { alignItems: "center", gap: 10 },
    message: { color: native.secondaryLabel, fontSize: 17, textAlign: "center" },
  });
}
