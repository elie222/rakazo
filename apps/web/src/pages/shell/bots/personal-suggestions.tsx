import { Trans, useLingui } from "@lingui/react/macro";
import { usePersonalSources } from "@rakazo/chat-ui/hooks";
import type { ProactiveOverview, RpcInput } from "@rakazo/contracts";
import { ROUTINE_WATCH_MAX_MINUTES, ROUTINE_WATCH_MIN_MINUTES } from "@rakazo/contracts";
import {
  Button,
  CheckInterval,
  Dialog,
  DialogContent,
  DialogTitle,
  Field,
  FieldError,
  FieldLabel,
  Input,
  OptionSelect,
  Switch,
  Textarea,
  useCopyText,
} from "@rakazo/ui-web";
import type { QueryKey } from "@tanstack/react-query";
import { hashKey, useQuery } from "@tanstack/react-query";
import { ChevronRight, LockKeyhole } from "lucide-react";
import { useId, useState } from "react";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

type Props = { botId: string; onOpenIntegrations?: () => void };

export function PersonalSuggestions({ botId, onOpenIntegrations }: Props) {
  const list = useSpaceQueries().proactive.list.queryOptions({ input: { botId } });
  const read = useQuery({ ...list, refetchOnMount: "always", gcTime: 0 });
  if (!read.isFetchedAfterMount || read.isError || !read.data) return null;
  return (
    <PrivateSources
      key={hashKey(list.queryKey)}
      botId={botId}
      onOpenIntegrations={onOpenIntegrations}
      queryKey={list.queryKey}
      data={read.data}
    />
  );
}

function PrivateSources({
  botId,
  data,
  queryKey,
  onOpenIntegrations,
}: Props & {
  data: ProactiveOverview;
  queryKey: QueryKey;
}) {
  const { t, i18n } = useLingui();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const ui = usePersonalSources(botId, data);
  const [copied, copy] = useCopyText();
  const { items, activeItem, activeDetail: detail } = ui;
  const untitled = t`Untitled event`;
  const options = useSave({
    sensitive: true,
    save: (_, rpc) => rpc.proactive.options({ botId }),
    onSaved: ui.setOptions,
    failed: t`Could not load connections`,
  });
  const discover = useSave({
    sensitive: true,
    save: (_, rpc) => rpc.proactive.calendars({ botId, account: ui.account }),
    onSaved: ui.setChoices,
    failed: t`Could not read the calendar account`,
  });
  const saved = {
    stale: [queryKey],
    sensitive: true,
    onSaved: ui.reset,
    failed: t`Could not save`,
  };
  const enable = useSave({
    ...saved,
    save: (_, rpc) =>
      ui.manual ? rpc.proactive.connect(ui.connect) : rpc.proactive.enable(ui.enable),
  });
  const change = useSave({
    ...saved,
    save: (input: RpcInput<"proactive/change">, rpc) => rpc.proactive.change(input),
  });
  const review = useSave({
    sensitive: true,
    save: (input: RpcInput<"proactive/open">, rpc) => rpc.proactive.open(input),
    onSaved: ui.show,
    failed: t`Could not check the source`,
  });
  const busy =
    enable.pending || change.pending || review.pending || options.pending || discover.pending;
  const choice = ui.manual ? ui.choices : ui.options;
  const source = ui.source;
  const interval = (
    <>
      <CheckInterval
        id={`${id}-check`}
        label={t`Check every`}
        unit={t`minutes`}
        value={ui.interval}
        onChange={ui.setIntervalText}
      />
      {!ui.valid ? (
        <FieldError>
          <Trans>
            Enter a whole number from {ROUTINE_WATCH_MIN_MINUTES} to {ROUTINE_WATCH_MAX_MINUTES}.
          </Trans>
        </FieldError>
      ) : null}
    </>
  );
  const date = (when: number) =>
    new Date(when).toLocaleString(i18n.locale || "en", { dateStyle: "medium", timeStyle: "short" });
  const button = (
    <Button size="sm" variant="ghost" disabled={busy} onClick={ui.reset}>
      <Trans>Back</Trans>
    </Button>
  );
  return (
    <>
      <Button
        type="button"
        className="mt-4 w-full justify-start"
        variant="ghost"
        onClick={() => setOpen(true)}
      >
        <LockKeyhole />
        <Trans>Email and calendar</Trans>
        {items.length > 0 ? <span className="text-muted-foreground">{items.length}</span> : null}
        <ChevronRight className="ml-auto" />
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!busy) {
            setOpen(value);
            ui.reset();
          }
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-y-auto">
          <DialogTitle className="pr-8 wrap-anywhere">
            {source?.name ?? (ui.adding ? t`Add source` : t`Email and calendar`)}
          </DialogTitle>
          {ui.adding ? (
            <div className="grid gap-4">
              {ui.manual && !ui.choices?.length ? (
                <>
                  {(["serverUrl", "username", "password"] as const).map((field) => (
                    <Field key={field}>
                      <FieldLabel htmlFor={id + field}>
                        {field === "serverUrl"
                          ? t`Calendar server`
                          : field === "username"
                            ? t`Username`
                            : t`App password`}
                      </FieldLabel>
                      <Input
                        id={id + field}
                        type={
                          field === "password" ? "password" : field === "serverUrl" ? "url" : "text"
                        }
                        autoComplete="off"
                        disabled={busy}
                        value={ui.account[field]}
                        onChange={(event) =>
                          ui.setAccount({ ...ui.account, [field]: event.target.value })
                        }
                      />
                    </Field>
                  ))}
                  {ui.choices?.length === 0 ? (
                    <p role="status" className="text-body-sm">
                      <Trans>No calendars found for this account.</Trans>
                    </p>
                  ) : null}
                  <Button
                    disabled={busy || !Object.values(ui.account).every(Boolean)}
                    onClick={() => discover.run()}
                  >
                    <Trans>Find calendars</Trans>
                  </Button>
                </>
              ) : (
                <>
                  {choice?.length ? (
                    <Field>
                      <FieldLabel htmlFor={`${id}-source`}>
                        <Trans>Source</Trans>
                      </FieldLabel>
                      <OptionSelect
                        id={`${id}-source`}
                        placeholder={t`Choose an account or calendar`}
                        value={ui.selected || null}
                        disabled={busy}
                        onValueChange={ui.select}
                        options={choice.map((c) => ({ value: c.id, label: c.name }))}
                      />
                    </Field>
                  ) : (
                    <p className="text-body-sm">
                      {options.pending
                        ? t`Checking connections…`
                        : t`No compatible accounts found.`}
                    </p>
                  )}
                  {!ui.manual && !ui.selected && !options.pending && onOpenIntegrations ? (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => {
                        ui.reset();
                        setOpen(false);
                        onOpenIntegrations();
                      }}
                    >
                      <Trans>Open Integrations</Trans>
                    </Button>
                  ) : null}
                  {!ui.manual && !ui.selected ? (
                    <Button variant="secondary" disabled={busy} onClick={() => ui.setManual(true)}>
                      <Trans>Add a CalDAV calendar</Trans>
                    </Button>
                  ) : null}
                  {ui.selected ? (
                    <>
                      {ui.periodic ? interval : null}
                      {ui.option?.consent ? (
                        <p className="text-body-sm">
                          <Trans>
                            Send excerpts of new email to {ui.option.consent.recipient} for review
                            with {ui.option.consent.model}. Up to 12 reviews a day may incur
                            charges. Replies stay private.
                          </Trans>
                        </p>
                      ) : (
                        <p className="text-body-sm">
                          <Trans>
                            Check this calendar for conflicts without AI. Invitations stay
                            unchanged.
                          </Trans>
                        </p>
                      )}
                      {ui.replace ? (
                        <p className="text-body-sm font-medium">
                          <Trans>
                            Switching bots removes your previous sources and suggestions in this
                            space.
                          </Trans>
                        </p>
                      ) : null}
                      <Button disabled={busy || !ui.valid} onClick={() => enable.run()}>
                        {ui.replace ? t`Switch bot and enable` : t`Allow and enable`}
                      </Button>
                    </>
                  ) : null}
                </>
              )}
              {button}
            </div>
          ) : source ? (
            <div className="grid gap-4">
              {!source.revoked && ui.periodic ? (
                <>
                  {interval}
                  <Button
                    disabled={busy || !ui.valid || ui.everyMinutes === source.everyMinutes}
                    onClick={() =>
                      change.run(ui.change({ kind: "interval", everyMinutes: Number(ui.interval) }))
                    }
                  >
                    <Trans>Save interval</Trans>
                  </Button>
                </>
              ) : null}
              {!source.revoked && data.alertsAvailable ? (
                <>
                  <div className="flex items-center justify-between">
                    <FieldLabel htmlFor={`${id}-alerts`}>
                      <Trans>Private phone alerts</Trans>
                    </FieldLabel>
                    <Switch id={`${id}-alerts`} checked={ui.alert} onCheckedChange={ui.setAlert} />
                  </div>
                  {ui.alert ? (
                    <div className="flex gap-3">
                      {(
                        [
                          ["start", t`From (hour)`, ui.start, ui.setStart],
                          ["end", t`Until (hour)`, ui.end, ui.setEnd],
                        ] as const
                      ).map(([field, label, value, set]) => (
                        <Field key={field}>
                          <FieldLabel htmlFor={id + field}>{label}</FieldLabel>
                          <Input
                            id={id + field}
                            type="number"
                            min={0}
                            max={24}
                            value={value}
                            onChange={(e) => set(e.target.value)}
                          />
                        </Field>
                      ))}
                    </div>
                  ) : null}
                  {!ui.validHours ? (
                    <FieldError>
                      <Trans>Use whole hours from 0 to 24 and end after the start.</Trans>
                    </FieldError>
                  ) : null}
                  <Button
                    variant="secondary"
                    disabled={busy || !ui.canSaveHours}
                    onClick={() => change.run(ui.change({ kind: "alerts", hours: ui.hours }))}
                  >
                    <Trans>Save alerts</Trans>
                  </Button>
                </>
              ) : null}
              {source.revoked ? (
                <p className="text-body-sm">
                  <Trans>Access changed. Remove this source and add it again.</Trans>
                </p>
              ) : (
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    change.run(ui.change({ kind: source.paused ? "resume" : "pause" }))
                  }
                >
                  {source.paused ? t`Resume` : t`Pause`}
                </Button>
              )}
              <Button variant="ghost" disabled={busy} onClick={() => setRemoving(source.id)}>
                <Trans>Remove source and suggestions</Trans>
              </Button>
              {removing === source.id ? (
                <ConfirmDialog
                  title={t`Remove source and suggestions?`}
                  description={source.name}
                  confirmLabel={t`Remove`}
                  busy={busy}
                  onCancel={() => setRemoving(undefined)}
                  onConfirm={() => {
                    setRemoving(undefined);
                    change.run(ui.change({ kind: "remove" }));
                  }}
                />
              ) : null}
              {button}
            </div>
          ) : ui.reviewing ? (
            <div className="grid gap-3">
              {detail ? (
                <>
                  {detail.sender || detail.subject ? (
                    <div className="text-body-sm text-muted-foreground wrap-anywhere">
                      {detail.sender ? <p dir="auto">{detail.sender}</p> : null}
                      {detail.subject ? <p dir="auto">{detail.subject}</p> : null}
                    </div>
                  ) : null}
                  <p dir="auto" className="font-medium wrap-anywhere">
                    {detail.overlapEnd
                      ? t`${detail.title || untitled} overlaps ${detail.details || untitled}`
                      : detail.title}
                  </p>
                  {!detail.overlapEnd ? (
                    <p dir="auto" className="wrap-anywhere">
                      {detail.details}
                    </p>
                  ) : null}
                  <p className="text-body-sm text-muted-foreground">
                    {detail.overlapEnd
                      ? `${date(detail.expiresAt)} – ${date(detail.overlapEnd)}`
                      : t`Expires ${date(detail.expiresAt)}`}
                  </p>
                  {detail.draft ? (
                    <>
                      <Textarea
                        aria-label={t`Your draft`}
                        value={ui.draft}
                        onChange={(e) => ui.setDraft(e.target.value)}
                      />
                      <Button onClick={() => void copy(ui.draft)}>
                        {copied ? t`Copied` : t`Copy draft`}
                      </Button>
                    </>
                  ) : null}
                </>
              ) : (
                <p>
                  <Trans>This suggestion could not be confirmed.</Trans>
                </p>
              )}
              {activeItem ? (
                <div className="flex flex-wrap gap-2">
                  {(["later", "dismiss"] as const).map((kind) => (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      key={kind}
                      onClick={() =>
                        change.run({
                          botId,
                          sourceId: activeItem.sourceId,
                          action: { kind, itemId: activeItem.id },
                        })
                      }
                    >
                      {kind === "later" ? t`Snooze for an hour` : t`Dismiss`}
                    </Button>
                  ))}
                </div>
              ) : null}
              {button}
            </div>
          ) : (
            <div className="grid gap-3">
              <p className="text-body-sm text-muted-foreground">
                <Trans>Only you can see these suggestions.</Trans>
              </p>
              {items.map((item) => (
                <Button
                  variant="ghost"
                  key={item.id}
                  className="h-auto justify-between whitespace-normal text-left"
                  disabled={busy}
                  onClick={() => review.run({ botId, sourceId: item.sourceId, itemId: item.id })}
                >
                  <span className="min-w-0 wrap-anywhere">
                    {item.overlapEnd
                      ? t`${item.title || untitled} overlaps another event`
                      : item.title}
                    <span className="block text-body-sm text-muted-foreground">
                      {data.sources.find((s) => s.id === item.sourceId)?.name}
                    </span>
                    <span className="block text-body-sm text-muted-foreground">
                      {date(item.expiresAt)}
                    </span>
                  </span>
                  <ChevronRight />
                </Button>
              ))}
              {!items.length && data.sources.length ? (
                <p className="text-body-sm">
                  <Trans>Nothing to review.</Trans>
                </p>
              ) : null}
              {data.sources.map((s) => (
                <Button
                  variant="ghost"
                  className="justify-between"
                  key={s.id}
                  disabled={busy}
                  onClick={() => ui.settings(s.id)}
                >
                  <span className="truncate">{s.name}</span>
                  <span className="ml-auto text-muted-foreground">
                    {s.revoked
                      ? t`Access changed`
                      : s.paused
                        ? t`Paused`
                        : s.failed
                          ? t`Check connection`
                          : s.everyMinutes
                            ? t`Every ${s.everyMinutes} min`
                            : t`On arrival`}
                  </span>
                  <ChevronRight />
                </Button>
              ))}
              <Button
                disabled={busy}
                onClick={() => {
                  ui.setAdding(true);
                  options.run();
                }}
              >
                <Trans>Add source</Trans>
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
