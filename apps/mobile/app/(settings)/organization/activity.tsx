import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type { AuditEventFilter } from "@rakazo/contracts";
import { AUDIT_OUTCOMES } from "@rakazo/contracts";
import type { AuditFilterDraft } from "@rakazo/core";
import { auditFilter, auditRoleChange, localDateKey } from "@rakazo/core";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useIsFocused } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet } from "react-native";
import { SettingsDateRow } from "../../../components/settings/settings-date-row";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
} from "../../../components/settings/settings-group";
import { LoadFailure } from "../../../components/ui/load-failure";
import { errorText } from "../../../lib/api/user-error";
import { useDateLocale } from "../../../lib/i18n/i18n";
import { useSideInsets } from "../../../lib/layout/side-insets";
import { queryClient, rpcQuery } from "../../../lib/query/query";
import { shareAuditExport } from "../../../lib/spaces/audit-export";
import { activeOrganization, useOrganizations } from "../../../lib/spaces/organizations";

export default function Activity() {
  const organization = activeOrganization(useOrganizations().data);
  return organization ? <ActivityPage key={organization.id} /> : <ActivityIndicator />;
}

function ActivityPage() {
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const [draft, setDraft] = useState<AuditFilterDraft>({});
  const [filter, setFilter] = useState<AuditEventFilter>({});
  const [open, setOpen] = useState(false);
  const [cursors, setCursors] = useState<string[]>([]);
  const log = useQuery(
    {
      ...rpcQuery("audit/events", { ...filter, limit: 50, cursor: cursors.at(-1) }),
      enabled: useIsFocused(),
      gcTime: 0,
      refetchOnWindowFocus: "always",
    },
    queryClient,
  );
  const download = useMutation(
    { mutationFn: shareAuditExport, onError: () => void log.refetch() },
    queryClient,
  );
  const outcomes = [
    { id: "all", title: t`All` },
    { id: "success", title: t`Success` },
    { id: "denied", title: t`Denied` },
    { id: "failure", title: t`Failure` },
  ];
  function apply(next: AuditFilterDraft) {
    setDraft(next);
    setFilter(auditFilter(next));
    setCursors([]);
    setOpen(false);
  }
  const next = log.data?.nextCursor;
  return (
    <ScrollView
      style={sideInsets}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.content}
    >
      <SettingsGroup>
        <SettingsRow
          title={Object.keys(filter).length ? t`Edit filters` : t`Filters`}
          chevron={open ? "down" : "right"}
          onPress={() => setOpen(!open)}
        />
        {open ? (
          <SettingsInputRow
            accessibilityLabel={t`Actor`}
            placeholder={t`Actor`}
            maxLength={200}
            autoCapitalize="none"
            autoCorrect={false}
            value={draft.actorLabel ?? ""}
            onChangeText={(actorLabel) => setDraft({ ...draft, actorLabel })}
          />
        ) : null}
        {open ? (
          <SettingsInputRow
            accessibilityLabel={t`Action`}
            placeholder={t`Action`}
            maxLength={128}
            autoCapitalize="none"
            autoCorrect={false}
            value={draft.action ?? ""}
            onChangeText={(action) => setDraft({ ...draft, action })}
          />
        ) : null}
        {open ? (
          <MenuView
            actions={outcomes}
            onPressAction={({ nativeEvent }) =>
              setDraft({
                ...draft,
                outcome: AUDIT_OUTCOMES.find((item) => item === nativeEvent.event),
              })
            }
          >
            <SettingsRow
              title={t`Outcome`}
              value={outcomes.find((item) => item.id === (draft.outcome ?? "all"))?.title}
              chevron="down"
            />
          </MenuView>
        ) : null}
        {open
          ? (["from", "through"] as const).map((key) => {
              const title = key === "from" ? t`From` : t`Through`;
              const day = draft[key];
              const change = (value: string) => setDraft({ ...draft, [key]: value });
              return day ? (
                <SettingsDateRow key={key} title={title} day={day} onChange={change} />
              ) : (
                <SettingsRow
                  key={key}
                  title={title}
                  value={t`Any date`}
                  onPress={() => change(localDateKey(new Date()))}
                />
              );
            })
          : null}
        {open ? (
          <SettingsRow
            title={t`Apply`}
            disabled={!!(draft.from && draft.through && draft.from > draft.through)}
            onPress={() => apply(draft)}
          />
        ) : null}
        {open ? <SettingsRow title={t`Clear`} onPress={() => apply({})} /> : null}
      </SettingsGroup>
      {log.isError ? (
        <LoadFailure message={errorText(log.error)} onRetry={() => void log.refetch()} />
      ) : log.data ? (
        <>
          <SettingsGroup>
            {log.data.events.map((event) => (
              <SettingsRow
                key={event.id}
                title={event.action}
                detail={[
                  event.actorLabel || event.actorType,
                  event.targetLabel,
                  auditRoleChange(event),
                  event.spaceName,
                  new Date(event.createdAt).toLocaleString(dateLocale),
                ]
                  .filter(Boolean)
                  .join("\n")}
                value={event.outcome}
              />
            ))}
            {!log.data.events.length ? <SettingsRow title={t`No matching events`} /> : null}
          </SettingsGroup>
          <SettingsGroup>
            {cursors.length ? (
              <SettingsRow
                title={t`Newer events`}
                onPress={() => setCursors(cursors.slice(0, -1))}
              />
            ) : null}
            {next ? (
              <SettingsRow title={t`Older events`} onPress={() => setCursors([...cursors, next])} />
            ) : null}
            <SettingsRow
              title={t`Export`}
              disabled={download.isPending}
              onPress={() => download.mutate(filter)}
              trailing={download.isPending ? <ActivityIndicator /> : undefined}
            />
            {download.isError ? <SettingsRow title={t`Could not export the log.`} /> : null}
          </SettingsGroup>
        </>
      ) : (
        <ActivityIndicator />
      )}
    </ScrollView>
  );
}
const styles = StyleSheet.create({ content: { padding: 20, gap: 24, paddingBottom: 40 } });
