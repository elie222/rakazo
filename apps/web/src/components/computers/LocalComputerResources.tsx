import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { LocalComputerResources, LocalComputerResourcesState } from "@rakazo/contracts";
import { LOCAL_CPU_COUNTS, LOCAL_MEMORY_GB, LOCAL_SCREEN_TIMEOUT_SECONDS } from "@rakazo/contracts";
import { Button, FormActions, Label, OptionSelect, Switch, toast } from "@rakazo/ui-web";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { useId, useState } from "react";
import { GLOBAL_LOCAL_RESOURCES_KEY } from "../../lib/computers/local-resources";
import { desktopBridge, desktopErrorMessage } from "../../lib/platform/desktop";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { Notice } from "../Notice";
import { SettingsGroup } from "../settings/SettingsRows";

type BotLocalResourcesState = {
  defaults: LocalComputerResources;
  override: LocalComputerResources | null;
};

/** Warn once local computers reserve, or would reserve after a restart, this much host memory. */
const CAPACITY_WARNING_RATIO = 0.8;

/** A provider value can still be selected after another window changes the default. */
function resourceValues(presets: readonly number[], saved: number, selected: number) {
  return [...new Set([...presets, saved, selected])].sort((left, right) => left - right);
}

function MemorySummary({
  state,
  memoryGb,
}: {
  state: LocalComputerResourcesState;
  memoryGb: number;
}) {
  const { reservedMemoryGb, hostMemoryGb, inheritedCount, overriddenMemoryGb, retainedMemoryGb } =
    state;
  const projectedMemoryGb =
    Math.ceil(memoryGb) * inheritedCount + overriddenMemoryGb + (retainedMemoryGb ?? 0);
  const nearCapacity =
    hostMemoryGb > 0 &&
    Math.max(reservedMemoryGb, projectedMemoryGb) >= hostMemoryGb * CAPACITY_WARNING_RATIO;

  return (
    <>
      <div
        data-testid="local-resources-reserved"
        className="mt-0.5 break-words text-body-sm text-muted-foreground"
      >
        <Trans>
          Reserved: {reservedMemoryGb} GB of {hostMemoryGb} GB memory
        </Trans>
      </div>
      {projectedMemoryGb !== reservedMemoryGb ? (
        <div
          data-testid="local-resources-projected"
          className="mt-0.5 break-words text-body-sm text-muted-foreground"
        >
          <Trans>
            After restart: {projectedMemoryGb} GB of {hostMemoryGb} GB memory
          </Trans>
        </div>
      ) : null}
      {nearCapacity ? (
        <Notice tone="warning" className="mt-2">
          <Trans>Some computers may not start. Stop a computer or choose less memory.</Trans>
        </Notice>
      ) : null}
    </>
  );
}

function LocalResourcesLoadError({
  fetching,
  onRetry,
}: {
  fetching: boolean;
  onRetry: () => void;
}) {
  return (
    <Notice tone="error">
      <Trans>Could not load</Trans>
      <Button variant="secondary" size="xs" className="ms-2" disabled={fetching} onClick={onRetry}>
        <Trans>Retry</Trans>
      </Button>
    </Notice>
  );
}

export function useGlobalLocalResources() {
  const computer = desktopBridge()?.computer;
  return useQuery({
    queryKey: GLOBAL_LOCAL_RESOURCES_KEY,
    refetchOnWindowFocus: "always",
    queryFn: async (): Promise<LocalComputerResourcesState | null> =>
      (await computer?.localResources?.({})) ?? null,
    enabled: typeof computer?.localResources === "function",
  });
}

async function rememberBotResources(
  queryClient: QueryClient,
  queryKey: QueryKey,
  override: LocalComputerResources | null,
) {
  await queryClient.cancelQueries({ queryKey, exact: true });
  queryClient.setQueryData<BotLocalResourcesState | null>(queryKey, (current) =>
    current ? { ...current, override } : current,
  );
}

/**
 * The local resources used by bot computers that run on this computer. The desktop app stores
 * defaults; a bot can inherit them or keep its own values.
 */
export function LocalComputerResourcesSettings() {
  const listing = useGlobalLocalResources();
  if (!listing.data) {
    if (!listing.isError) return null;
    return (
      <SettingsGroup title={<Trans>Local resources</Trans>} data-testid="local-computer-resources">
        <div className="px-4 py-3">
          <LocalResourcesLoadError
            fetching={listing.isFetching}
            onRetry={() => void listing.refetch()}
          />
        </div>
      </SettingsGroup>
    );
  }
  return (
    <SettingsGroup title={<Trans>Local resources</Trans>} data-testid="local-computer-resources">
      <LocalComputerResourcesEditor scope="global" state={listing.data} />
    </SettingsGroup>
  );
}

/**
 * A dedicated bot's local resources, carried inside its settings card beside Own computer. The
 * parent shows it only for a dedicated bot that can be edited with no computer switch pending; a
 * server without local resources answers null and this stays hidden.
 */
export function BotLocalComputerResources({ botId }: { botId: string }) {
  const queries = useSpaceQueries();
  const read = queries.computer.localResources.queryOptions({ input: { botId } });
  const listing = useQuery({ ...read, refetchOnWindowFocus: "always" });
  if (!listing.data) {
    if (!listing.isError) return null;
    return (
      <div data-testid="bot-local-resources" className="py-2">
        <LocalResourcesLoadError
          fetching={listing.isFetching}
          onRetry={() => void listing.refetch()}
        />
      </div>
    );
  }
  return (
    <LocalComputerResourcesEditor
      key={botId}
      scope="bot"
      botId={botId}
      queryKey={read.queryKey}
      state={listing.data}
    />
  );
}

type EditorProps =
  | { scope: "global"; state: LocalComputerResourcesState }
  | { scope: "bot"; state: BotLocalResourcesState; botId: string; queryKey: QueryKey };

function ResourcePickerRow({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <Label htmlFor={id} className="text-body font-normal text-foreground">
        {label}
      </Label>
      <OptionSelect
        id={id}
        aria-label={label}
        size="sm"
        className="w-32 max-w-full"
        value={value}
        onValueChange={onChange}
        options={options}
      />
    </div>
  );
}

function LocalComputerResourcesEditor(props: EditorProps) {
  const { t } = useLingui();
  const ids = useId();
  const queryClient = useQueryClient();
  // Only fields the person changed; untouched fields follow the latest saved values.
  const [draft, setDraft] = useState<Partial<LocalComputerResources> | null>(null);
  const [restartNeeded, setRestartNeeded] = useState(false);
  const global = props.scope === "global" ? props.state : null;
  const saved =
    props.scope === "global"
      ? props.state.defaults
      : (props.state.override ?? props.state.defaults);
  const effective = draft ? { ...saved, ...draft } : saved;
  const inheriting = props.scope === "bot" && props.state.override === null;
  const canReset = props.scope === "global" || !inheriting;
  const editing = draft !== null;

  function updateDraft(patch: Partial<LocalComputerResources>) {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }

  const save = useSave({
    save: async (resources: LocalComputerResources | null, client) => {
      if (props.scope === "global") {
        const computer = desktopBridge()?.computer;
        if (!computer?.localResources) throw new Error(t`Local resources are unavailable`);
        const previous = props.state.defaults;
        const next = await computer.localResources({ resources });
        if (!next) throw new Error(t`Local resources are unavailable`);
        await queryClient.cancelQueries({ queryKey: GLOBAL_LOCAL_RESOURCES_KEY, exact: true });
        queryClient.setQueryData<LocalComputerResourcesState | null>(
          GLOBAL_LOCAL_RESOURCES_KEY,
          next,
        );
        return { previous, effective: next.defaults };
      }
      const previous = props.state.override ?? props.state.defaults;
      const effective = resources ?? props.state.defaults;
      await client.computer.setLocalResources({ botId: props.botId, resources });
      await rememberBotResources(queryClient, props.queryKey, resources);
      return { previous, effective };
    },
    stale: [...(props.scope === "bot" ? [props.queryKey] : []), GLOBAL_LOCAL_RESOURCES_KEY],
    onSaved: async (outcome) => {
      if (
        outcome.effective.memoryGb !== outcome.previous.memoryGb ||
        outcome.effective.cpus !== outcome.previous.cpus
      )
        setRestartNeeded(true);
      setDraft(null);
      toast.success(t`Saved`);
      if (props.scope === "global") {
        // Defaults are part of every bot's read.
        await queryClient.invalidateQueries({
          predicate: ({ queryKey: [path] }) =>
            Array.isArray(path) && path.slice(-2).join(".") === "computer.localResources",
        });
      }
    },
    failed: t`Could not save local resources`,
  });

  const restart = useSave({
    save: async () => {
      const computer = desktopBridge()?.computer;
      if (!computer?.restartLocalRuntime) return;
      await computer.restartLocalRuntime().catch((error: unknown) => {
        throw new Error(desktopErrorMessage(error));
      });
    },
    failed: t`Could not restart local runtime`,
  });
  const canRestartRuntime =
    props.scope === "global" &&
    typeof desktopBridge()?.computer?.restartLocalRuntime === "function";

  const cpuCount = (cpus: number) => t`${plural(cpus, { one: "# CPU", other: "# CPUs" })}`;
  const formatSummary = (resources: LocalComputerResources) => {
    const memory = t`${resources.memoryGb} GB memory`;
    const cpus = cpuCount(resources.cpus);
    const timeout = t`${resources.screenTimeoutSeconds}s screen timeout`;
    const recovery = resources.autoRecovery ? t`Auto-recovery on` : t`Auto-recovery off`;
    return [memory, cpus, timeout, recovery].join(", ");
  };
  const summary = formatSummary(saved);
  const summaryLine = global
    ? t`Defaults: ${summary}`
    : inheriting
      ? t`Using defaults: ${summary}`
      : t`Custom: ${summary}`;

  const pending = save.pending;
  const memoryId = `${ids}-memory`;
  const cpusId = `${ids}-cpus`;
  const timeoutId = `${ids}-screen-timeout`;
  const recoveryId = `${ids}-auto-recovery`;
  const recoveryHintId = `${ids}-auto-recovery-hint`;

  function startEditing() {
    save.reset();
    setDraft({});
  }

  function cancelEditing() {
    save.reset();
    setDraft(null);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !draft) return;
    save.run(effective);
  }

  return (
    <div
      data-testid={`local-resources-${props.scope}`}
      className={props.scope === "global" ? "px-4 py-3" : "py-2"}
    >
      <div className="flex min-h-12 flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-48">
          {props.scope === "bot" ? (
            <div className="text-body text-foreground">
              <Trans>Local resources</Trans>
            </div>
          ) : null}
          <div
            data-testid="local-resources-summary"
            className={`${props.scope === "bot" ? "mt-0.5 " : ""}break-words text-body-sm text-muted-foreground`}
          >
            {summaryLine}
          </div>
          {global ? <MemorySummary state={global} memoryGb={effective.memoryGb} /> : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {!editing ? (
            <>
              {canRestartRuntime ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={restart.pending}
                  onClick={() => restart.run()}
                >
                  {restart.pending ? (
                    <Trans>Restarting…</Trans>
                  ) : (
                    <Trans>Restart local runtime</Trans>
                  )}
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                aria-label={t`Edit local resources`}
                disabled={pending}
                onClick={startEditing}
              >
                <Trans>Edit</Trans>
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {restartNeeded ? (
        <Notice tone="warning" className="mt-3">
          {global ? (
            <Trans>Stop then start the affected computers to apply changes.</Trans>
          ) : (
            <Trans>Stop then start this bot's computer to apply changes.</Trans>
          )}
        </Notice>
      ) : null}

      {draft ? (
        <form
          className="mt-3 rounded-lg border border-border p-3"
          onSubmit={submit}
          data-testid="local-resources-form"
        >
          <fieldset className="contents" disabled={pending}>
            <div className="grid gap-2">
              <ResourcePickerRow
                id={memoryId}
                label={t`Memory`}
                value={String(effective.memoryGb)}
                onChange={(value) => updateDraft({ memoryGb: Number(value) })}
                options={resourceValues(LOCAL_MEMORY_GB, saved.memoryGb, effective.memoryGb).map(
                  (gb) => ({
                    value: String(gb),
                    label: t`${gb} GB`,
                  }),
                )}
              />
              <ResourcePickerRow
                id={cpusId}
                label={t`CPUs`}
                value={String(effective.cpus)}
                onChange={(value) => updateDraft({ cpus: Number(value) })}
                options={resourceValues(LOCAL_CPU_COUNTS, saved.cpus, effective.cpus).map(
                  (cpus) => ({
                    value: String(cpus),
                    label: cpuCount(cpus),
                  }),
                )}
              />
              <ResourcePickerRow
                id={timeoutId}
                label={t`Screen timeout`}
                value={String(effective.screenTimeoutSeconds)}
                onChange={(value) =>
                  updateDraft({
                    screenTimeoutSeconds: Number(
                      value,
                    ) as LocalComputerResources["screenTimeoutSeconds"],
                  })
                }
                options={LOCAL_SCREEN_TIMEOUT_SECONDS.map((seconds) => ({
                  value: String(seconds),
                  label: t`${seconds} seconds`,
                }))}
              />
              <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-1">
                <div className="min-w-0 flex-1 basis-40">
                  <Label htmlFor={recoveryId} className="text-body font-normal text-foreground">
                    <Trans>Auto-recovery</Trans>
                  </Label>
                  <p id={recoveryHintId} className="mt-0.5 text-body-sm text-muted-foreground">
                    <Trans>Recovers a damaged computer when it starts.</Trans>
                  </p>
                </div>
                <Switch
                  id={recoveryId}
                  size="sm"
                  aria-describedby={recoveryHintId}
                  checked={effective.autoRecovery}
                  onCheckedChange={(checked) => updateDraft({ autoRecovery: checked })}
                />
              </div>
            </div>
          </fieldset>
          <FormActions
            className="mt-4"
            destructive={
              canReset ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={pending}
                  onClick={() => save.run(null)}
                >
                  <Trans>Reset to defaults</Trans>
                </Button>
              ) : undefined
            }
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={cancelEditing}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" size="sm" disabled={pending}>
              {pending ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
            </Button>
          </FormActions>
        </form>
      ) : null}
    </div>
  );
}
