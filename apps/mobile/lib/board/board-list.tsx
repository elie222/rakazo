import type { MenuComponentRef } from "@expo/ui/community/menu";
import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type { Ticket, TicketStatus } from "@rakazo/contracts";
import { TICKET_STATUSES, TicketStatusSchema } from "@rakazo/contracts";
import { useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Platform,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
} from "react-native";
import {
  SettingsGroup,
  SettingsRow,
  useStackedSettings,
} from "../../components/settings/settings-group";
import type { ResolvedAppearance } from "../appearance/appearance";
import { useSideInsets } from "../layout/side-insets";
import { native, useResolvedAppearance, useThemedStyles } from "../native/native";
import type { BoardSection } from "./board";
import { boardRefreshFailure, ticketRefLine, ticketStatusLabel } from "./board";

export type BoardListProps = {
  sections: BoardSection[];
  /** A failed refresh while older tickets are still shown. */
  error: string;
  /** Counts failed loads, so a repeat of the same error is announced again. */
  refreshFailures: number;
  /** A move is saving: no other is offered until it ends. */
  moving?: boolean;
  /** The ticket's field values as one line, empty when it has none to show. */
  summary: (ticket: Ticket) => string;
  onMove: (ticket: Ticket, status: TicketStatus) => void;
  onArchive: (ticket: Ticket) => void;
  /** Absent when the board has no fields to edit. */
  onEditFields?: (ticket: Ticket) => void;
  onRefresh: () => Promise<void>;
};

/** Settings-style groups, one per column or lane; iOS renders the same groups as a SwiftUI list. */
export function BoardList({
  sections,
  error,
  refreshFailures,
  moving = false,
  summary,
  onMove,
  onArchive,
  onEditFields,
  onRefresh,
}: BoardListProps) {
  const styles = useThemedStyles(createStyles);
  const stacked = useStackedSettings();
  const sideInsets = useSideInsets();
  const colorScheme = useResolvedAppearance();
  const [refreshing, setRefreshing] = useState(false);
  // A failed refresh leaves older tickets on screen, so tell screen readers it failed.
  useEffect(() => {
    if (error) AccessibilityInfo.announceForAccessibility(boardRefreshFailure(error));
  }, [error, refreshFailures]);
  return (
    <ScrollView
      style={[styles.screen, sideInsets]}
      contentContainerStyle={[styles.content, stacked && styles.compactContent]}
      contentInsetAdjustmentBehavior="automatic"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            void onRefresh().finally(() => setRefreshing(false));
          }}
        />
      }
    >
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {boardRefreshFailure(error)}
        </Text>
      ) : null}
      {sections.map((section) => (
        <SettingsGroup key={section.key} label={section.title}>
          {section.tickets.map((ticket) => (
            <TicketMoveRow
              key={ticket.id}
              ticket={ticket}
              detail={[ticketRefLine(ticket, section.showStatus), summary(ticket)]
                .filter(Boolean)
                .join("\n")}
              colorScheme={colorScheme}
              moving={moving}
              onMove={onMove}
              onArchive={onArchive}
              onEditFields={onEditFields}
            />
          ))}
        </SettingsGroup>
      ))}
    </ScrollView>
  );
}

function TicketMoveRow({
  ticket,
  detail,
  colorScheme,
  moving,
  onMove,
  onArchive,
  onEditFields,
}: Pick<BoardListProps, "onMove" | "onArchive" | "onEditFields"> & {
  ticket: Ticket;
  detail: string;
  colorScheme: ResolvedAppearance;
  moving: boolean;
}) {
  const { t } = useLingui();
  const menu = useRef<MenuComponentRef>(null);
  // Android's menu host handles pointer input but is not itself accessible.
  const openMenu = Platform.OS === "android" ? () => menu.current?.show() : undefined;
  const statuses = ticket.archivedAt
    ? []
    : TICKET_STATUSES.filter((status) => status !== ticket.status);
  const archive =
    ticket.archivedAt !== undefined
      ? [{ id: "archive", title: ticket.archivedAt ? t`Restore ticket` : t`Archive ticket` }]
      : [];
  const editFields =
    onEditFields && !ticket.archivedAt ? [{ id: "fields", title: t`Edit fields` }] : [];
  if (moving) return <SettingsRow title={ticket.title} detail={detail} disabled dimmed />;
  return (
    <MenuView
      ref={menu}
      actions={[
        ...statuses.map((status) => ({ id: status, title: ticketStatusLabel(status) })),
        ...editFields,
        ...archive,
      ]}
      colorScheme={colorScheme}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "archive") onArchive(ticket);
        else if (nativeEvent.event === "fields") onEditFields?.(ticket);
        else {
          const status = TicketStatusSchema.safeParse(nativeEvent.event);
          if (status.success) onMove(ticket, status.data);
        }
      }}
      title={t`Ticket actions`}
    >
      <SettingsRow
        accessibilityRole="button"
        title={ticket.title}
        detail={detail}
        onPress={openMenu}
      />
    </MenuView>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32 },
    compactContent: { paddingHorizontal: 8 },
    error: { color: native.secondaryLabel, fontSize: 15, paddingHorizontal: 16, paddingBottom: 12 },
  });
}
