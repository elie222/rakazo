import { Trans, useLingui } from "@lingui/react/macro";
import type { Routine, RoutineEventTrigger } from "@rakazo/contracts";
import { ROUTINE_NAME_MAX_LENGTH } from "@rakazo/contracts";
import {
  cronFromPreset,
  isOneShotRoutineCrons,
  routineCanEnd,
  routineDestinations,
  wallClock,
} from "@rakazo/core";
import { eventContainsText } from "@rakazo/core/routine-presets";
import { routineDestinationLabel, routineSharingConsent } from "@rakazo/i18n/routine-event";
import {
  Button,
  Checkbox,
  Field,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Switch,
  Textarea,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, X } from "lucide-react";
import { useId, useState } from "react";
import { useIdentityConfirmation } from "../../components/account/ConfirmIdentityDialog";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useSpaceQueries } from "../../lib/query/query";
import type { RoutineDraftState } from "../../lib/routines/routine-draft";
import {
  draftEventTriggers,
  routineDraftDirty,
  routineDraftEventTriggered,
  routineNeedsOneShotArm,
  withoutMessageTrigger,
} from "../../lib/routines/routine-draft";
import { PanelHeader } from "../shell/panel-header";
import { RoutineRunHistory } from "./RoutineRunHistory";
import { RoutineSchedule } from "./RoutineSchedule";
import { RoutineOwnerNote } from "./routine-editor/access-note";
import { AddTriggerMenu } from "./routine-editor/add-trigger-menu";
import {
  AppTriggerCard,
  defaultAppTriggerDraft,
  useAppTriggerCatalog,
} from "./routine-editor/app-trigger-card";
import { RoutineModelSettings } from "./routine-editor/model-settings";
import {
  EmailTriggerCard,
  EventContainsField,
  EventWhereList,
  InboundTriggerCard,
  MessageTriggerCard,
  SpaceEventTriggerCard,
  WatchTriggerCard,
} from "./routine-editor/trigger-cards";

export function RoutineEditor({
  bot,
  draft,
  onChange,
  editing,
  timezone,
  webhook,
  githubPath,
  messagingApp,
  messageProviders,
  saving,
  running,
  error,
  onBack,
  onClose,
  onSave,
  onSetActive,
  onCopy,
  onTestRun,
  onDelete,
  onEnsureWebhook,
  onRotateWebhook,
  onRevealWebhook,
  onHideWebhook,
  onConnectApps,
}: {
  bot: { id: string; name: string };
  draft: RoutineDraftState;
  onChange: (next: RoutineDraftState) => void;
  editing: Routine | null;
  timezone: string;
  webhook: { path: string; secret: string | null; configured: boolean };
  githubPath: string;
  messagingApp?: string;
  messageProviders: string[];
  saving: boolean;
  running: boolean;
  error: string | null;
  onBack: () => void;
  onClose: () => void;
  onSave: () => void;
  /** Turns another member's routine on or off at once, since nothing else in it can be saved. */
  onSetActive: (active: boolean) => void;
  /** Opens a new routine like another member's, which runs as the viewer once saved. */
  onCopy: () => void;
  onTestRun: () => void;
  onDelete: () => void;
  onEnsureWebhook: () => Promise<void>;
  onRotateWebhook: () => Promise<void>;
  onRevealWebhook: () => Promise<void>;
  onHideWebhook: () => void;
  onConnectApps?: () => void;
}) {
  const { t } = useLingui();
  const fieldId = useId();
  // Going back or closing with unsaved edits asks first; a clean editor leaves at once.
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  // The run time a one-time routine starts with is made from the clock, so remember it per routine.
  // Only an unarmed one-time routine starts with one; any other keeps an edit made while saving.
  const openedRunAt = () =>
    editing && routineNeedsOneShotArm(editing, editing.crons) ? draft.runAtLocal : "";
  const [opened, setOpened] = useState(() => ({ editing, runAtLocal: openedRunAt() }));
  if (opened.editing !== editing) setOpened({ editing, runAtLocal: openedRunAt() });
  const leave = (exit: () => void) =>
    routineDraftDirty(draft, editing, opened.runAtLocal) ? setLeaving(() => exit) : exit();
  const { withIdentityConfirmation, identityDialog } = useIdentityConfirmation();
  // Closing the confirmation is a choice, and other failures show as the editor's error.
  const revealWebhook = () => void withIdentityConfirmation(onRevealWebhook).catch(() => undefined);
  const queries = useSpaceQueries();
  const scheduleStatus = useQuery({
    ...queries.routines.list.queryOptions({ input: { botId: editing?.botId ?? "" } }),
    enabled: editing !== null && draft.active,
    refetchOnWindowFocus: "always",
    select: (routines) => routines.find((routine) => routine.id === editing?.id) ?? null,
  });
  // Null when this server receives no email or the bot is another member's, which hides the trigger.
  const email = useQuery(queries.bots.emailAddress.queryOptions({ input: { botId: bot.id } })).data;
  const appTriggerCatalog = useAppTriggerCatalog(editing?.editable !== false);
  const scheduleDelayed =
    !scheduleStatus.isError &&
    (scheduleStatus.data === undefined
      ? editing?.scheduleDelayed
      : scheduleStatus.data?.scheduleDelayed);
  const hasTriggers =
    draft.schedules.length > 0 ||
    draft.webhookEnabled ||
    draft.githubEnabled ||
    draft.spaceEvents.length > 0 ||
    draft.appTriggers.length > 0 ||
    Boolean(draft.messageProvider) ||
    Boolean(draft.emailSenders) ||
    Boolean(draft.watch);
  const condition = (trigger: RoutineEventTrigger) => {
    const where = draft.eventWhere[trigger] ?? draft.savedEventFilters[trigger]?.where ?? {};
    return (
      <>
        <EventContainsField
          id={`${fieldId}-${trigger}-contains`}
          value={
            draft.eventContains[trigger] ?? eventContainsText(draft.savedEventFilters, trigger)
          }
          onChange={(text) =>
            onChange({ ...draft, eventContains: { ...draft.eventContains, [trigger]: text } })
          }
        />
        <EventWhereList
          trigger={trigger}
          where={where}
          onRemove={(field) =>
            onChange({
              ...draft,
              eventWhere: {
                ...draft.eventWhere,
                [trigger]: Object.fromEntries(
                  Object.entries(where).filter(([name]) => name !== field),
                ),
              },
            })
          }
        />
      </>
    );
  };
  const groups =
    useQuery(queries.routines.deliveryGroups.queryOptions({ input: { botId: bot.id } })).data ?? [];
  const destinations = routineDestinations(draft, editing, groups);
  const canTest =
    Boolean(editing) &&
    !saving &&
    !running &&
    !destinations.changed &&
    !(editing?.editable === false && editing.resultDelivery);
  // Only the owner changes another member's routine; anyone may still turn it on or off.
  const readOnly = editing?.editable === false;
  const draftCrons = draft.schedules.map(cronFromPreset);
  const needsOneShotArm = editing != null && routineNeedsOneShotArm(editing, draftCrons);
  const repeats = routineCanEnd(
    draftCrons,
    draft.watch !== null,
    routineDraftEventTriggered(draft),
  );

  return (
    <div>
      <PanelHeader>
        <Button
          variant="ghost"
          size="icon-lg"
          onClick={() => leave(onBack)}
          className="text-muted-foreground"
          aria-label={t`Back`}
        >
          <ChevronLeft className="size-4.5" strokeWidth={1.75} />
        </Button>
        <div className="text-body-lg font-medium text-foreground">
          <Trans>Routine</Trans>
        </div>
        <Button
          variant="ghost"
          size="icon-lg"
          onClick={() => leave(onClose)}
          className="text-muted-foreground"
          aria-label={t`Close`}
        >
          <X className="size-4.5" strokeWidth={1.75} />
        </Button>
      </PanelHeader>

      <RoutineOwnerNote routine={editing} />

      <div className="mb-5 flex items-center justify-between gap-3">
        <Field orientation="horizontal" className="w-fit">
          <Switch
            id={`${fieldId}-active`}
            checked={draft.active}
            // Arming a one-time routine sets when it runs, which only its owner decides.
            disabled={readOnly && (saving || needsOneShotArm)}
            onCheckedChange={(active) =>
              readOnly ? onSetActive(active) : onChange({ ...draft, active })
            }
          />
          <FieldLabel htmlFor={`${fieldId}-active`} className="font-normal text-foreground/75">
            <Trans>Active</Trans>
          </FieldLabel>
        </Field>
        <div className="flex items-center gap-2">
          {/* A draft is discarded by going back; only a saved routine can be deleted. */}
          {editing ? (
            <Button variant="secondary" disabled={saving || running} onClick={onDelete}>
              <Trans>Delete</Trans>
            </Button>
          ) : null}
          <Button variant="secondary" disabled={!canTest} onClick={onTestRun}>
            {running ? t`Running…` : t`Run now`}
          </Button>
        </div>
      </div>

      {draft.active && scheduleDelayed ? (
        <p role="status" className="mb-5 text-body text-warning">
          <Trans>Schedule delayed</Trans>
        </p>
      ) : null}

      <fieldset disabled={readOnly} className="min-w-0">
        <Field>
          <FieldLabel htmlFor={`${fieldId}-name`} className="font-normal text-muted-foreground">
            <Trans>Name</Trans>
          </FieldLabel>
          <Input
            id={`${fieldId}-name`}
            value={draft.name}
            maxLength={ROUTINE_NAME_MAX_LENGTH}
            placeholder={t`Name this routine`}
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
          />
        </Field>

        <Field className="mt-5">
          <FieldLabel htmlFor={`${fieldId}-prompt`} className="font-normal text-muted-foreground">
            <Trans>Instruction</Trans>
          </FieldLabel>
          <Textarea
            id={`${fieldId}-prompt`}
            value={draft.prompt}
            placeholder={t`What should this routine do each time it runs?`}
            onChange={(e) => onChange({ ...draft, prompt: e.target.value })}
            // Focus reveals a textarea's caret line, not its box, which would leave the top border
            // under the panel header.
            onFocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest" })}
            rows={4}
          />
        </Field>

        {destinations.choices.length ? (
          <fieldset className="mt-5 space-y-2 text-body">
            <legend className="mb-2 text-muted-foreground">
              <Trans>Send results to</Trans>
            </legend>
            <div className="max-h-48 space-y-2 overflow-y-auto">
              {destinations.choices.map((choice, index) => (
                <Field key={choice.id} orientation="horizontal">
                  <Checkbox
                    id={`${fieldId}-chat-${index}`}
                    checked={choice.checked}
                    disabled={readOnly || choice.disabled}
                    onCheckedChange={() => onChange({ ...draft, ...choice.change })}
                  />
                  <FieldLabel
                    htmlFor={`${fieldId}-chat-${index}`}
                    className="break-words font-normal"
                  >
                    {routineDestinationLabel(choice)}
                  </FieldLabel>
                </Field>
              ))}
            </div>
            {destinations.confirm ? (
              <Field orientation="horizontal">
                <Checkbox
                  id={`${fieldId}-sharing`}
                  checked={Boolean(draft.sharingConfirmed)}
                  onCheckedChange={(sharingConfirmed) => onChange({ ...draft, sharingConfirmed })}
                />
                <FieldLabel htmlFor={`${fieldId}-sharing`} className="font-normal">
                  {routineSharingConsent()}
                </FieldLabel>
              </Field>
            ) : null}
          </fieldset>
        ) : null}

        <div className="mt-5 text-body text-muted-foreground">
          <div className="flex items-center gap-2">
            <Trans>When to run</Trans>
            <span className="text-label text-muted-foreground/70">{timezone}</span>
            <RoutineModelSettings
              messagingApp={draft.resultDelivery?.originalChat === false ? undefined : messagingApp}
              draft={draft}
              onChange={onChange}
              fieldId={fieldId}
              computerOffered={editing?.useComputer !== undefined}
            />
          </div>

          <div className="mt-2 space-y-2">
            {draft.schedules.map((preset, index) => (
              <RoutineSchedule
                key={index}
                value={preset}
                onChange={(next) =>
                  onChange({
                    ...draft,
                    schedules: draft.schedules.map((item, i) => (i === index ? next : item)),
                  })
                }
                onRemove={() =>
                  onChange({ ...draft, schedules: draft.schedules.filter((_, i) => i !== index) })
                }
              />
            ))}

            {draft.webhookEnabled ? (
              <InboundTriggerCard
                kind="webhook"
                saved={Boolean(editing)}
                path={webhook.path}
                secret={webhook.secret}
                configured={webhook.configured}
                onRemove={() => onChange({ ...draft, webhookEnabled: false })}
                onRotate={() => void onRotateWebhook()}
                onReveal={revealWebhook}
                onHide={onHideWebhook}
              >
                {condition("webhook")}
              </InboundTriggerCard>
            ) : null}

            {draft.githubEnabled ? (
              <InboundTriggerCard
                kind="github"
                saved={Boolean(editing)}
                path={githubPath}
                secret={webhook.secret}
                configured={webhook.configured}
                onRemove={() => onChange({ ...draft, githubEnabled: false })}
                onRotate={() => void onRotateWebhook()}
                onReveal={revealWebhook}
                onHide={onHideWebhook}
              >
                {condition("git")}
              </InboundTriggerCard>
            ) : null}

            {draft.watch ? (
              <WatchTriggerCard
                key={editing?.id ?? "draft"}
                botId={bot.id}
                watch={draft.watch}
                savedMcp={editing?.watch?.kind === "mcp"}
                state={editing?.watch ? editing.watchState : null}
                onChange={(watch) => onChange({ ...draft, watch })}
                onRemove={() => onChange({ ...draft, watch: null })}
              >
                {draftEventTriggers(draft).watch ? condition("watch") : null}
              </WatchTriggerCard>
            ) : null}

            {draft.messageProvider ? (
              <MessageTriggerCard
                provider={draft.messageProvider}
                onRemove={() => onChange(withoutMessageTrigger(draft))}
              >
                {condition("chat")}
              </MessageTriggerCard>
            ) : null}

            {/* Shown without email too, so a server that stopped receiving mail still lets it go. */}
            {draft.emailSenders ? (
              <EmailTriggerCard
                key={bot.id}
                bot={bot}
                domain={email?.domain ?? null}
                address={email?.address ?? null}
                senders={draft.emailSenders}
                onChange={(emailSenders) => onChange({ ...draft, emailSenders })}
                onRemove={() => onChange({ ...draft, emailSenders: null })}
              >
                {condition("email")}
              </EmailTriggerCard>
            ) : null}

            {draft.spaceEvents.map((eventSub, index) => (
              <SpaceEventTriggerCard
                key={index}
                topic={eventSub.topic}
                onChange={(topic) =>
                  onChange({
                    ...draft,
                    spaceEvents: draft.spaceEvents.map((item, at) =>
                      at === index ? { ...item, topic } : item,
                    ),
                  })
                }
                onRemove={() =>
                  onChange({
                    ...draft,
                    spaceEvents: draft.spaceEvents.filter((_, at) => at !== index),
                  })
                }
              />
            ))}

            {draft.appTriggers.map((appSub, index) => (
              <AppTriggerCard
                key={`app-${index}`}
                idPrefix={`${fieldId}-app-${index}`}
                value={appSub}
                catalog={appTriggerCatalog}
                onConnectApps={onConnectApps}
                onChange={(next) =>
                  onChange({
                    ...draft,
                    appTriggers: draft.appTriggers.map((item, at) => (at === index ? next : item)),
                  })
                }
                onRemove={() =>
                  onChange({
                    ...draft,
                    appTriggers: draft.appTriggers.filter((_, at) => at !== index),
                  })
                }
              />
            ))}

            {repeats ? (
              <Field>
                <FieldLabel htmlFor={`${fieldId}-ends`} className="font-normal">
                  <Trans>Ends</Trans>
                </FieldLabel>
                <InputGroup>
                  <InputGroupInput
                    id={`${fieldId}-ends`}
                    type="date"
                    value={draft.endsOn}
                    min={wallClock(new Date(), timezone).slice(0, 10)}
                    onChange={(e) => onChange({ ...draft, endsOn: e.target.value })}
                  />
                  {draft.endsOn && !readOnly ? (
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        size="icon-sm"
                        aria-label={t`Remove end date`}
                        onClick={() => onChange({ ...draft, endsOn: "" })}
                      >
                        <X />
                      </InputGroupButton>
                    </InputGroupAddon>
                  ) : null}
                </InputGroup>
              </Field>
            ) : null}

            {needsOneShotArm ? (
              <Field>
                <FieldLabel
                  htmlFor={`${fieldId}-run-at`}
                  className="font-normal text-muted-foreground"
                >
                  <Trans>Run at</Trans>
                </FieldLabel>
                <Input
                  id={`${fieldId}-run-at`}
                  type="datetime-local"
                  value={draft.runAtLocal}
                  onChange={(e) => onChange({ ...draft, runAtLocal: e.target.value })}
                  aria-label={t`Run at`}
                />
              </Field>
            ) : null}
          </div>

          {readOnly ? null : (
            <AddTriggerMenu
              draft={draft}
              onChange={onChange}
              fieldId={fieldId}
              messageProviders={messageProviders}
              emailAvailable={Boolean(email)}
              appTriggersAvailable={appTriggerCatalog.providers.length > 0}
              onAddAppTrigger={() =>
                onChange({
                  ...draft,
                  appTriggers: [...draft.appTriggers, defaultAppTriggerDraft(appTriggerCatalog)],
                  useComputer: false,
                })
              }
              webhookConfigured={webhook.configured}
              onEnsureWebhook={onEnsureWebhook}
            />
          )}
        </div>
      </fieldset>

      <div className="mt-5">
        {readOnly ? (
          // A one-time routine is set up from chat, so it has no copy here.
          isOneShotRoutineCrons(editing.crons) ? null : (
            <Button variant="secondary" disabled={saving || running} onClick={onCopy}>
              <Trans>Make a copy</Trans>
            </Button>
          )
        ) : (
          <Button
            disabled={saving || running || !hasTriggers || !destinations.canSave}
            onClick={onSave}
          >
            {saving ? t`Saving…` : t`Save`}
          </Button>
        )}
      </div>
      {error ? (
        <p role="alert" className="mt-3 text-body-sm text-destructive">
          {error}
        </p>
      ) : null}

      {editing ? <RoutineRunHistory key={editing.id} routineId={editing.id} /> : null}
      {identityDialog}
      <ConfirmDialog
        open={leaving !== null}
        onCancel={() => setLeaving(null)}
        title={<Trans>Discard unsaved changes?</Trans>}
        confirmLabel={<Trans>Discard</Trans>}
        onConfirm={() => {
          const exit = leaving;
          setLeaving(null);
          exit?.();
        }}
      />
    </div>
  );
}
