import { useLingui } from "@lingui/react/macro";
import { usePersonalSources } from "@rakazo/chat-ui/hooks";
import type { ProactiveOverview, RpcInput } from "@rakazo/contracts";
import { ROUTINE_WATCH_MAX_MINUTES, ROUTINE_WATCH_MIN_MINUTES } from "@rakazo/contracts";
import type { QueryKey } from "@tanstack/react-query";
import { hashKey } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import { useRouter } from "expo-router";
import { useEffect, useEffectEvent, useState } from "react";
import { Alert, Text, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useMobileTokens } from "../../lib/native/native";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../settings/settings-group";

type Props = {
  botId: string;
  initialItem?: string;
};

export function PersonalSuggestions({ botId, initialItem }: Props) {
  const query = rpcQuery("proactive/list", { botId });
  const read = useScreenQuery({ ...query, gcTime: 0 });
  if (!read.isFetchedAfterMount || read.isError || !read.data) return null;
  return (
    <PrivateSources
      key={hashKey([query.queryKey, initialItem])}
      botId={botId}
      initialItem={initialItem}
      queryKey={query.queryKey}
      data={read.data}
    />
  );
}

function PrivateSources({
  botId,
  initialItem,
  data,
  queryKey,
}: Props & {
  data: ProactiveOverview;
  queryKey: QueryKey;
}) {
  const { t, i18n } = useLingui();
  const tokens = useMobileTokens();
  const router = useRouter();
  const [open, setOpen] = useState(!!initialItem);
  const ui = usePersonalSources(botId, data);
  const { items, activeItem, activeDetail: detail } = ui;
  const protect = {
    sensitive: true,
    onFailed: (error: Error) =>
      Alert.alert(
        t`Could not check the source`,
        errorText(error, t`Check your connection and try again.`),
      ),
  };
  const options = useSave({
    ...protect,
    save: (_, send) => send("proactive/options", { botId }),
    onSaved: ui.setOptions,
  });
  const discover = useSave({
    ...protect,
    save: (_, send) => send("proactive/calendars", { botId, account: ui.account }),
    onSaved: ui.setChoices,
  });
  const saved = { ...protect, stale: [queryKey], onSaved: ui.reset };
  const enable = useSave({
    ...saved,
    save: (_, send) =>
      ui.manual ? send("proactive/connect", ui.connect) : send("proactive/enable", ui.enable),
  });
  const change = useSave({
    ...saved,
    save: (input: RpcInput<"proactive/change">, send) => send("proactive/change", input),
  });
  const review = useSave({
    ...protect,
    save: (input: RpcInput<"proactive/open">, send) => send("proactive/open", input),
    onSaved: ui.show,
  });
  // Resolve the opaque alert against this owner's fresh list before requesting any details.
  const openAlert = useEffectEvent((id: string) => {
    const item = items.find((i) => i.id === id);
    if (item) review.run({ botId, sourceId: item.sourceId, itemId: item.id });
  });
  useEffect(() => {
    if (initialItem) openAlert(initialItem);
  }, [initialItem]);
  const busy =
    enable.pending || change.pending || review.pending || options.pending || discover.pending;
  const source = ui.source;
  const choice = ui.manual ? ui.choices : ui.options;
  const date = (when: number) =>
    new Date(when).toLocaleString(i18n.locale || "en", { dateStyle: "medium", timeStyle: "short" });
  function number(title: string, value: string, set: (next: string) => void, unit?: string) {
    return (
      <SettingsRow
        title={title}
        detail={
          unit && !ui.valid
            ? t`Enter a whole number from ${ROUTINE_WATCH_MIN_MINUTES} to ${ROUTINE_WATCH_MAX_MINUTES}.`
            : undefined
        }
        trailing={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <TextInput
              accessibilityLabel={unit ? `${title} ${unit}` : title}
              keyboardType="number-pad"
              value={value}
              onChangeText={set}
              style={{ color: tokens.foreground, minWidth: 48, textAlign: "right" }}
            />
            {unit ? <Text style={{ color: tokens.mutedForeground }}>{unit}</Text> : null}
          </View>
        }
      />
    );
  }
  const interval = number(t`Check every`, ui.interval, ui.setIntervalText, t`minutes`);
  const back = <SettingsRow title={t`Back`} tinted disabled={busy} onPress={ui.reset} />;
  const label = t`Email and calendar`;
  if (!open)
    return (
      <SettingsGroup>
        <SettingsRow
          title={label}
          value={items.length ? String(items.length) : undefined}
          chevron="right"
          onPress={() => setOpen(true)}
        />
      </SettingsGroup>
    );
  if (ui.adding)
    return (
      <SettingsGroup
        label={t`Source`}
        footer={
          ui.replace
            ? t`Switching bots removes your previous sources and suggestions in this space.`
            : undefined
        }
      >
        {ui.manual && !ui.choices?.length
          ? [
              ...(["serverUrl", "username", "password"] as const).map((field) => {
                const name =
                  field === "serverUrl"
                    ? t`Calendar server`
                    : field === "username"
                      ? t`Username`
                      : t`App password`;
                return (
                  <SettingsInputRow
                    key={field}
                    accessibilityLabel={name}
                    placeholder={name}
                    secureTextEntry={field === "password"}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!busy}
                    value={ui.account[field]}
                    onChangeText={(text) => ui.setAccount({ ...ui.account, [field]: text })}
                  />
                );
              }),
              ui.choices?.length === 0 ? (
                <SettingsRow key="empty" title={t`No calendars found for this account.`} />
              ) : null,
              <SettingsRow
                key="find"
                title={t`Find calendars`}
                tinted
                disabled={busy || !Object.values(ui.account).every(Boolean)}
                onPress={() => discover.run()}
              />,
            ]
          : null}
        {choice?.map((c) => (
          <SettingsRow
            key={c.id}
            title={c.name}
            accessibilityRole="radio"
            accessibilityState={{ checked: c.id === ui.selected }}
            disabled={busy}
            value={c.id === ui.selected ? t`Selected` : undefined}
            onPress={() => ui.select(c.id)}
          />
        ))}
        {!ui.manual && !choice?.length ? (
          <SettingsRow
            title={options.pending ? t`Checking connections…` : t`No compatible accounts found.`}
          />
        ) : null}
        {!ui.manual && !ui.selected && !options.pending ? (
          <SettingsRow
            title={t`Open Integrations`}
            chevron="right"
            disabled={busy}
            onPress={() => {
              ui.reset();
              setOpen(false);
              router.push("/integrations");
            }}
          />
        ) : null}
        {!ui.manual && !ui.selected ? (
          <SettingsRow
            title={t`Add a CalDAV calendar`}
            tinted
            disabled={busy}
            onPress={() => ui.setManual(true)}
          />
        ) : null}
        {ui.selected && ui.periodic ? interval : null}
        {ui.selected ? (
          <SettingsRow
            title={
              ui.option?.consent
                ? t`Send excerpts of new email to ${ui.option.consent.recipient} for review with ${ui.option.consent.model}. Up to 12 reviews a day may incur charges. Replies stay private.`
                : t`Check this calendar for conflicts without AI. Invitations stay unchanged.`
            }
          />
        ) : null}
        {ui.selected ? (
          <SettingsRow
            title={ui.replace ? t`Switch bot and enable` : t`Allow and enable`}
            tinted
            disabled={busy || !ui.valid}
            onPress={() => enable.run()}
          />
        ) : null}
        {back}
      </SettingsGroup>
    );
  if (source) {
    const canSetInterval = !source.revoked && ui.periodic;
    const canSetAlerts = !source.revoked && data.alertsAvailable;
    return (
      <SettingsGroup label={source.name}>
        {canSetInterval ? interval : null}
        {canSetInterval ? (
          <SettingsRow
            title={t`Save interval`}
            tinted
            disabled={busy || !ui.valid || ui.everyMinutes === source.everyMinutes}
            onPress={() =>
              change.run(ui.change({ kind: "interval", everyMinutes: Number(ui.interval) }))
            }
          />
        ) : null}
        {canSetAlerts ? (
          <SettingsSwitch label={t`Private phone alerts`} value={ui.alert} onChange={ui.setAlert} />
        ) : null}
        {canSetAlerts && ui.alert ? number(t`From (hour)`, ui.start, ui.setStart) : null}
        {canSetAlerts && ui.alert ? number(t`Until (hour)`, ui.end, ui.setEnd) : null}
        {canSetAlerts && !ui.validHours ? (
          <SettingsRow title={t`Use whole hours from 0 to 24 and end after the start.`} />
        ) : null}
        {canSetAlerts ? (
          <SettingsRow
            title={t`Save alerts`}
            tinted
            disabled={busy || !ui.canSaveHours}
            onPress={() => change.run(ui.change({ kind: "alerts", hours: ui.hours }))}
          />
        ) : null}
        {source.revoked ? (
          <SettingsRow title={t`Access changed. Remove this source and add it again.`} />
        ) : (
          <SettingsRow
            title={source.paused ? t`Resume` : t`Pause`}
            tinted
            disabled={busy}
            onPress={() => change.run(ui.change({ kind: source.paused ? "resume" : "pause" }))}
          />
        )}
        <SettingsRow
          title={t`Remove source and suggestions`}
          destructive
          disabled={busy}
          onPress={() =>
            Alert.alert(t`Remove source and suggestions?`, source.name, [
              { text: t`Cancel`, style: "cancel" },
              {
                text: t`Remove`,
                style: "destructive",
                onPress: () => change.run(ui.change({ kind: "remove" })),
              },
            ])
          }
        />
        {back}
      </SettingsGroup>
    );
  }
  const untitled = t`Untitled event`;
  if (ui.reviewing)
    return (
      <SettingsGroup label={label}>
        {detail?.sender ? (
          <SettingsRow title={detail.sender} detail={detail.subject} />
        ) : detail?.subject ? (
          <SettingsRow title={detail.subject} />
        ) : null}
        {detail?.overlapEnd ? (
          <SettingsRow
            title={t`${detail.title || untitled} overlaps ${detail.details || untitled}`}
          />
        ) : detail ? (
          <SettingsRow title={detail.title} detail={detail.details} />
        ) : (
          <SettingsRow title={t`This suggestion could not be confirmed.`} />
        )}
        {detail ? (
          <SettingsRow
            title={
              detail.overlapEnd ? date(detail.expiresAt) : t`Expires ${date(detail.expiresAt)}`
            }
            value={detail.overlapEnd ? date(detail.overlapEnd) : undefined}
          />
        ) : null}
        {detail?.draft ? (
          <SettingsInputRow
            accessibilityLabel={t`Your draft`}
            multiline
            value={ui.draft}
            onChangeText={ui.setDraft}
          />
        ) : null}
        {detail?.draft ? (
          <SettingsRow
            title={t`Copy draft`}
            tinted
            onPress={() => void Clipboard.setStringAsync(ui.draft)}
          />
        ) : null}
        {activeItem
          ? (["later", "dismiss"] as const).map((kind) => (
              <SettingsRow
                tinted
                key={kind}
                title={kind === "later" ? t`Snooze for an hour` : t`Dismiss`}
                disabled={busy}
                onPress={() =>
                  change.run({
                    botId,
                    sourceId: activeItem.sourceId,
                    action: { kind, itemId: activeItem.id },
                  })
                }
              />
            ))
          : null}
        {back}
      </SettingsGroup>
    );
  return (
    <SettingsGroup label={label} footer={t`Only you can see these suggestions.`}>
      {items.map((item) => (
        <SettingsRow
          key={item.id}
          title={item.overlapEnd ? t`${item.title || untitled} overlaps another event` : item.title}
          detail={data.sources.find((s) => s.id === item.sourceId)?.name}
          value={date(item.expiresAt)}
          chevron="right"
          disabled={busy}
          onPress={() => review.run({ botId, sourceId: item.sourceId, itemId: item.id })}
        />
      ))}
      {!items.length && data.sources.length ? <SettingsRow title={t`Nothing to review.`} /> : null}
      {data.sources.map((s) => (
        <SettingsRow
          key={s.id}
          disabled={busy}
          title={s.name}
          value={
            s.revoked
              ? t`Access changed`
              : s.paused
                ? t`Paused`
                : s.failed
                  ? t`Check connection`
                  : s.everyMinutes
                    ? t`Every ${s.everyMinutes} min`
                    : t`On arrival`
          }
          chevron="right"
          onPress={() => ui.settings(s.id)}
        />
      ))}
      <SettingsRow
        title={t`Add source`}
        disabled={busy}
        tinted
        onPress={() => {
          ui.setAdding(true);
          options.run();
        }}
      />
      <SettingsRow title={t`Close`} disabled={busy} onPress={() => setOpen(false)} />
    </SettingsGroup>
  );
}
