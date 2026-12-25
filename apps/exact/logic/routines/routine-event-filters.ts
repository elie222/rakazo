import type {
  RoutineEventFilter,
  RoutineEventFilters,
  RoutineEventTrigger,
  RoutineWatch,
} from "@rakazo/contracts";
import {
  buildRoutineEventFilters,
  ROUTINE_EVENT_CONTAINS_MAX,
  ROUTINE_EVENT_PHRASE_MAX_LENGTH,
  ROUTINE_EVENT_TRIGGERS,
  routineEventTriggers,
} from "@rakazo/core/routine-presets";
import {
  describeRoutineEventField,
  englishRoutineEventMessage,
  routineEventConditionParts,
} from "@rakazo/i18n/routine-event-messages";
import type { Result } from "../../app.contract.d.ts";
import { Refusal } from "../api/client.ts";

type Draft = Result<"routineEdit">["draft"];

export function eventFilterLabel(
  trigger: RoutineEventTrigger,
  filter: RoutineEventFilter | undefined,
): string {
  return routineEventConditionParts(trigger, filter, "en", englishRoutineEventMessage).join(", ");
}

export function routineConditionDraft(filters: RoutineEventFilters): Draft["conditions"] {
  return ROUTINE_EVENT_TRIGGERS.flatMap((trigger) => {
    const filter = filters[trigger];
    if (!filter) return [];
    const phrases = filter.contains ?? [];
    return [
      {
        trigger,
        text: phrases.join(", "),
        phrases,
        description: filter.description ?? "",
        fields: Object.entries(filter.where ?? {}).map(([name, values]) => ({
          name,
          values,
          label: describeRoutineEventField(trigger, name, values, "en", englishRoutineEventMessage),
        })),
        removed: [],
      },
    ];
  });
}

export function routineEventFiltersFromDraft(draft: Draft, watch: RoutineWatch | null) {
  const active = routineEventTriggers({
    webhookEnabled: draft.webhook,
    githubEnabled: draft.github,
    messageProvider: draft.message,
    emailSenders: draft.email,
    watch,
  });
  const saved = Object.fromEntries(
    draft.conditions.map(({ trigger, phrases, description, fields }) => [
      trigger,
      {
        ...(phrases.length ? { contains: phrases } : {}),
        where: Object.fromEntries(fields.map(({ name, values }) => [name, values])),
        ...(description ? { description } : {}),
      },
    ]),
  );
  const text = Object.fromEntries(draft.conditions.map(({ trigger, text }) => [trigger, text]));
  const fields = Object.fromEntries(
    draft.conditions.map(({ trigger, fields, removed }) => [
      trigger,
      Object.fromEntries(
        fields
          .filter(({ name }) => !removed.includes(name))
          .map(({ name, values }) => [name, values]),
      ),
    ]),
  );
  const result = buildRoutineEventFilters({ active, saved, text, fields });
  if ("invalidPhrases" in result) {
    throw new Refusal(
      `Use up to ${ROUTINE_EVENT_CONTAINS_MAX} words or phrases of at most ${ROUTINE_EVENT_PHRASE_MAX_LENGTH} characters each.`,
    );
  }
  return result;
}
