import { useLingui } from "@lingui/react/macro";
import type { TicketListScope, TicketStatus } from "@rakazo/contracts";
import { TICKET_LIST_SCOPES, ticketInScope } from "@rakazo/contracts";
import { useIsFocused, useRouter } from "expo-router";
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
import { boardSections, ticketFieldSummary } from "../lib/board/board";
import { BoardList } from "../lib/board/board-list";
import { NewTicketSheet } from "../lib/board/new-ticket-sheet";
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
  const [scope, setScope] = useState<TicketListScope>("board");
  const [creating, setCreating] = useState(false);
  const [groupBy, setGroupBy] = useState<string[]>([]);
  const router = useRouter();
  const dateLocale = useDateLocale();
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
          ? t`Could not move the task`
          : input.archived
            ? t`Could not archive the task`
            : t`Could not restore the task`,
        errorText(cause, t`Try again.`),
      ),
  });
  useSpaceChanges("board", () => refreshRpcQueries("tickets/list"), useIsFocused());
  const labels: Record<TicketListScope, string> = {
    board: t`All tasks`,
    open: t`Open tasks`,
    archived: t`Archived`,
  };
  const fields = list.data?.fields ?? [];
  const grouped = groupBy.filter((id) => fields.some((field) => field.id === id));
  useScreenHeader({
    title: scope === "board" ? t`Tasks` : labels[scope],
    actions: [
      {
        kind: "menu",
        label: t`Task options`,
        symbol:
          scope === "board"
            ? "line.3.horizontal.decrease.circle"
            : "line.3.horizontal.decrease.circle.fill",
        items: [
          ...TICKET_LIST_SCOPES.map((value) => ({
            id: value,
            label: labels[value],
            selected: scope === value,
          })),
          ...fields.map(({ id, name }) => ({
            id: `group:${id}`,
            label: t`Group by ${name}`,
            selected: grouped.includes(id),
          })),
          // Servers without ticket fields leave them out of the list.
          ...(list.data?.fields ? [{ id: "fields", label: t`Task fields` }] : []),
        ],
        onSelect: (id) => {
          const next = TICKET_LIST_SCOPES.find((value) => value === id);
          const field = fields.find((candidate) => id === `group:${candidate.id}`);
          if (next) setScope(next);
          else if (id === "fields") router.push("/board-fields");
          else if (field)
            setGroupBy(
              grouped.includes(field.id)
                ? grouped.filter((item) => item !== field.id)
                : [...grouped, field.id],
            );
        },
        Fallback: HeaderFilterMenuFallback,
      },
      {
        kind: "icon",
        label: t`New task`,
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
            message={scope === "board" ? t`No tasks yet.` : t`No matching tasks`}
            action={
              scope === "board"
                ? { label: t`New task`, prominence: "primary", onPress: () => setCreating(true) }
                : { label: t`Show all tasks`, onPress: () => setScope("board") }
            }
          >
            {scope === "board" ? (
              <AskBotButton
                conversationMode="shared"
                prompt={t`Create a task on the Tasks board for `}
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
            ? (ticket) =>
                router.push({ pathname: "/ticket-fields", params: { ticketId: ticket.id } })
            : undefined
        }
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
        fields={fields}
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
