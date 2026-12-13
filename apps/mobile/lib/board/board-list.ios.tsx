import { Button, Menu, Section, Text, VStack } from "@expo/ui/swift-ui";
import {
  contentShape,
  disabled,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  multilineTextAlignment,
  refreshable,
  shapes,
} from "@expo/ui/swift-ui/modifiers";
import { useLingui } from "@lingui/react/macro";
import { TICKET_STATUSES } from "@rakazo/contracts";
import { useEffect } from "react";
import { AccessibilityInfo } from "react-native";
import { NativeInsetList, useInsetListEdges } from "../../components/native/native-inset-list";
import { useFloatingHeaderInset } from "../layout/floating-header";
import { native, useMobileTokens, useResolvedAppearance } from "../native/native";
import { boardRefreshFailure, ticketRefLine, ticketStatusLabel } from "./board";
import type { BoardListProps } from "./board-list";

/** A SwiftUI inset list: a section per column or lane, and a pull-down menu on each ticket to move it. */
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
  const { t } = useLingui();
  const headerInset = useFloatingHeaderInset();
  const edges = useInsetListEdges();
  const tokens = useMobileTokens();
  // Re-rendered with the appearance, so the rows read the new theme's `native` colours.
  useResolvedAppearance();
  const lastKey = sections.at(-1)?.key;
  // A failed refresh leaves older tickets on screen, so tell VoiceOver it failed.
  useEffect(() => {
    if (error) AccessibilityInfo.announceForAccessibility(boardRefreshFailure(error));
  }, [error, refreshFailures]);
  return (
    <NativeInsetList
      background={native.groupedPage}
      seedColor={tokens.foreground}
      modifiers={[refreshable(onRefresh)]}
    >
      {headerInset > 0 || error ? (
        <Section
          modifiers={edges.modifiers}
          header={edges.header}
          footer={
            error ? (
              <Text modifiers={[font({ textStyle: "footnote" })]}>
                {boardRefreshFailure(error)}
              </Text>
            ) : undefined
          }
        >
          {null}
        </Section>
      ) : null}
      {sections.map((section) => (
        <Section
          key={section.key}
          title={section.title}
          footer={section.key === lastKey ? edges.footer : undefined}
        >
          {section.tickets.map((ticket) => (
            <Menu
              key={ticket.id}
              modifiers={[disabled(moving)]}
              label={
                <VStack
                  alignment="leading"
                  spacing={2}
                  modifiers={[
                    frame({ maxWidth: Number.POSITIVE_INFINITY, alignment: "leading" }),
                    contentShape(shapes.rectangle()),
                  ]}
                >
                  <Text
                    modifiers={[
                      font({ textStyle: "footnote" }),
                      foregroundStyle({ type: "hierarchical", style: "secondary" }),
                    ]}
                  >
                    {ticketRefLine(ticket, section.showStatus)}
                  </Text>
                  <Text
                    modifiers={[
                      lineLimit(2),
                      multilineTextAlignment("leading"),
                      foregroundStyle(tokens.foreground),
                    ]}
                  >
                    {ticket.title}
                  </Text>
                  {summary(ticket) ? (
                    <Text
                      modifiers={[
                        lineLimit(1),
                        font({ textStyle: "footnote" }),
                        foregroundStyle({ type: "hierarchical", style: "secondary" }),
                      ]}
                    >
                      {summary(ticket)}
                    </Text>
                  ) : null}
                </VStack>
              }
            >
              {!ticket.archivedAt ? (
                <Section title={t`Move to`}>
                  {TICKET_STATUSES.filter((status) => status !== ticket.status).map((status) => (
                    <Button
                      key={status}
                      label={ticketStatusLabel(status)}
                      onPress={() => onMove(ticket, status)}
                    />
                  ))}
                </Section>
              ) : null}
              {onEditFields && !ticket.archivedAt ? (
                <Button label={t`Edit fields`} onPress={() => onEditFields(ticket)} />
              ) : null}
              {ticket.archivedAt !== undefined ? (
                <Button
                  label={ticket.archivedAt ? t`Restore task` : t`Archive task`}
                  onPress={() => onArchive(ticket)}
                />
              ) : null}
            </Menu>
          ))}
        </Section>
      ))}
    </NativeInsetList>
  );
}
