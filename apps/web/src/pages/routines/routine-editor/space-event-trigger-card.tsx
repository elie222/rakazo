import { Trans, useLingui } from "@lingui/react/macro";
import type { SpaceEventSource } from "@rakazo/contracts";
import { Button, Field, FieldLabel, Input, OptionSelect } from "@rakazo/ui-web";
import { X, Zap } from "lucide-react";
import { useId } from "react";
import type { SpaceEventDraft } from "../../../lib/routines/routine-draft";
import { EventWhereList } from "./trigger-cards";

export function SpaceEventTriggerCard({
  trigger,
  sources,
  onChange,
  onRemove,
}: {
  trigger: SpaceEventDraft;
  sources: readonly SpaceEventSource[] | undefined;
  onChange: (next: SpaceEventDraft) => void;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const source = sources?.find((bot) => bot.botId === trigger.botId);
  // A saved topic stays choosable once it has dropped off the bot's recent topics.
  const topics =
    source?.topics.includes(trigger.topic) || !trigger.topic
      ? (source?.topics ?? [])
      : [trigger.topic, ...(source?.topics ?? [])];
  return (
    <div className="rounded-xl border border-border p-3" data-testid="routine-space-event-card">
      <div className="flex items-center gap-2.5 px-0.5">
        <Zap size={16} strokeWidth={1.6} className="text-muted-foreground" aria-hidden />
        <span className="flex-1 text-body-lg text-foreground">
          <Trans>When a bot sends an event</Trans>
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t`Remove bot event trigger`}
          onClick={onRemove}
          className="text-muted-foreground"
        >
          <X />
        </Button>
      </div>
      <div className="mt-2.5 space-y-2.5">
        <OptionSelect
          aria-label={t`Bot`}
          placeholder={sources ? t`Pick a bot` : t`Loading bots…`}
          value={trigger.botId || null}
          options={(sources ?? []).map((bot) => ({ value: bot.botId, label: bot.name }))}
          onValueChange={(botId) =>
            onChange({ ...trigger, botId, topic: "", where: {}, field: "", values: "" })
          }
        />
        {trigger.botId ? (
          sources?.length && !source ? (
            <p className="px-0.5 text-body-sm text-muted-foreground">
              <Trans>This bot was archived, so it sends no events.</Trans>
            </p>
          ) : topics.length ? (
            <OptionSelect
              aria-label={t`Event`}
              placeholder={t`Pick an event`}
              value={trigger.topic || null}
              options={topics.map((topic) => ({
                value: topic,
                label: source?.prefix ? `${source.prefix}.${topic}` : topic,
              }))}
              onValueChange={(topic) => onChange({ ...trigger, topic })}
            />
          ) : (
            <p className="px-0.5 text-body-sm text-muted-foreground">
              <Trans>This bot hasn't sent an event yet.</Trans>
            </p>
          )
        ) : null}
        <EventWhereList
          trigger="webhook"
          where={trigger.where}
          onRemove={(field) => {
            const { [field]: _removed, ...where } = trigger.where;
            onChange({ ...trigger, where });
          }}
        />
        {trigger.topic ? (
          <div className="flex gap-2">
            <Field className="w-2/5">
              <FieldLabel htmlFor={`${id}-field`} className="font-normal">
                <Trans>Only when field</Trans>
              </FieldLabel>
              <Input
                id={`${id}-field`}
                value={trigger.field}
                placeholder={t`status`}
                onChange={(e) => onChange({ ...trigger, field: e.target.value })}
              />
            </Field>
            <Field className="flex-1">
              <FieldLabel htmlFor={`${id}-values`} className="font-normal">
                <Trans>has one of</Trans>
              </FieldLabel>
              <Input
                id={`${id}-values`}
                value={trigger.values}
                placeholder={t`failed, error`}
                onChange={(e) => onChange({ ...trigger, values: e.target.value })}
              />
            </Field>
          </div>
        ) : null}
      </div>
    </div>
  );
}
