import { Trans, useLingui } from "@lingui/react/macro";
import type { ListedBot, Routine } from "@rakazo/contracts";
import { ROUTINE_MENTION_BATCH_MAX } from "@rakazo/contracts";
import { botModelKey, modelOptionKey, parseModelOptionKey } from "@rakazo/core";
import { OptionSelect, SectionHeading, Spinner } from "@rakazo/ui-web";
import { useQueries, useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { SettingsGroup, SettingsRow } from "../../components/settings/SettingsRows";
import { connectedModelOptions } from "../../lib/models/model-catalog";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { useMemberLimits } from "../../lib/spaces/space-policy";
import { ComposerModelPicker } from "../shell/composer/composer-model-picker";

const refresh = { refetchOnMount: "always" } as const;

/**
 * Every bot and routine the member may change, by Space, each with the model it runs on. It stays
 * folded until opened, and reads the lists again each time it opens.
 */
export function ModelsInUse() {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <section className="mb-8" data-testid="models-in-use">
      <SectionHeading variant="heading" className="mb-2.5 flex min-h-7 items-center">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((next) => !next)}
          className="flex items-center gap-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Trans>Models in use</Trans>
          <ChevronDown
            aria-hidden="true"
            className={`size-4 transition-transform ${open ? "rotate-180" : ""}`}
          />
        </button>
      </SectionHeading>
      {open ? (
        <div id={id} className="space-y-6">
          <SpacesInUse />
        </div>
      ) : null}
    </section>
  );
}

function SpacesInUse() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const spaces = useQuery({ ...queries.spaces.list.queryOptions(), ...refresh }).data?.spaces;
  if (!spaces) {
    return (
      <div className="grid place-items-center py-6">
        <Spinner className="size-5 text-muted-foreground" aria-label={t`Loading…`} />
      </div>
    );
  }
  return spaces.map((space) => (
    <SpaceRpcProvider key={space.id} spaceId={space.id}>
      <SpaceModels name={spaces.length > 1 ? space.name : undefined} />
    </SpaceRpcProvider>
  ));
}

/** A private bot's settings are its creator's or a Space owner's to change. */
function canChangeBotModel(bot: Pick<ListedBot, "conversationMode" | "canChangeConversationMode">) {
  return bot.conversationMode !== "private" || bot.canChangeConversationMode === true;
}

function SpaceModels({ name }: { name?: string }) {
  const queries = useSpaceQueries();
  // A Space that runs every bot on one model leaves nothing here to change.
  const locked = Boolean(useMemberLimits().model);
  const bots = useQuery({ ...queries.bots.list.queryOptions(), ...refresh }).data;
  const credentials = useQuery({ ...queries.models.credentials.queryOptions(), ...refresh }).data;
  const catalog = useQuery({ ...queries.models.list.queryOptions(), ...refresh }).data;
  const shown = bots?.filter(canChangeBotModel) ?? [];
  const batches: string[][] = [];
  for (let at = 0; at < shown.length; at += ROUTINE_MENTION_BATCH_MAX)
    batches.push(shown.slice(at, at + ROUTINE_MENTION_BATCH_MAX).map((bot) => bot.id));
  const routineLists = useQueries({
    queries: batches.map((botIds) => ({
      ...queries.routines.listForMentions.queryOptions({ input: { botIds } }),
      ...refresh,
    })),
  });
  if (locked || !bots || !credentials || !catalog || !shown.length) return null;
  const routinesOf = new Map(
    routineLists.flatMap((list) => list.data ?? []).map((entry) => [entry.botId, entry.routines]),
  );
  const modelOptions = connectedModelOptions(credentials, catalog).map((option) => ({
    value: option.key,
    label: option.label,
  }));

  return (
    <SettingsGroup as="ul" title={name}>
      {shown.flatMap((bot) => [
        <li key={bot.id} data-testid={`models-in-use-bot-${bot.id}`}>
          <SettingsRow
            label={bot.name}
            description={botModelKey(bot) ? <Trans>Own model</Trans> : <Trans>Main model</Trans>}
            control={<ComposerModelPicker bot={bot} onSaved={() => undefined} />}
          />
        </li>,
        ...(routinesOf.get(bot.id) ?? [])
          .filter((routine) => routine.editable !== false)
          .map((routine) => (
            <li
              key={routine.id}
              className="ps-6"
              data-testid={`models-in-use-routine-${routine.id}`}
            >
              <RoutineModelRow routine={routine} options={modelOptions} />
            </li>
          )),
      ])}
    </SettingsGroup>
  );
}

/** A routine runs on its bot's model unless it has its own, as in its Advanced settings. */
function RoutineModelRow({
  routine,
  options,
}: {
  routine: Routine;
  options: { value: string; label: string }[];
}) {
  const { t } = useLingui();
  const id = useId();
  const queries = useSpaceQueries();
  const save = useSave({
    save: (key: string, client) => {
      const model = key ? parseModelOptionKey(key) : null;
      // A new model starts on its own default thinking level, as in the routine's settings.
      return client.routines.update({
        routineId: routine.id,
        modelProvider: model?.provider ?? null,
        modelId: model?.modelId ?? null,
        thinkingLevel: null,
      });
    },
    stale: [queries.routines.listForMentions.key()],
    failed: t`Could not change the model`,
  });
  const saved =
    routine.modelProvider && routine.modelId
      ? modelOptionKey(routine.modelProvider, routine.modelId)
      : "";
  const value = save.pending ? (save.input ?? saved) : saved;
  return (
    <SettingsRow
      label={routine.name}
      labelFor={id}
      control={
        <OptionSelect
          id={id}
          size="sm"
          className="w-fit max-w-56"
          value={value}
          disabled={save.pending}
          onValueChange={(key) => {
            if (key !== saved) save.run(key);
          }}
          options={[
            { value: "", label: t`Bot's model` },
            // A model no connection offers now still shows, so the row names what it runs on.
            ...(value && !options.some((option) => option.value === value)
              ? [{ value, label: parseModelOptionKey(value)?.modelId ?? value }]
              : []),
            ...options,
          ]}
        />
      }
    />
  );
}
