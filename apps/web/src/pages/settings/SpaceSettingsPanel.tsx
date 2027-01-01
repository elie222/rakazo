import { Trans, useLingui } from "@lingui/react/macro";
import { formatShortHistoryDate } from "@rakazo/core";
import { Button, Input } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { SettingsGroup, SettingsRow } from "../../components/settings/SettingsRows";
import { SpaceMembersSettings } from "../../components/spaces/SpaceMembersSettings";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
import type { SettingsSpace } from "../shell/create-delete-dialogs";
import { DeleteSpaceDialog } from "../shell/create-delete-dialogs";
import { ExportBotsDialog } from "./ExportBotsDialog";
import { SpaceBrowserSetting } from "./SpaceBrowserSetting";
import { SpaceBrowserSyncSetting } from "./SpaceBrowserSyncSetting";
import { SpacePolicySettings } from "./SpacePolicySettings";
import { SpaceSettingOverrides } from "./SpaceSettingOverrides";

/**
 * One space's page: its name, its members, the account settings it customizes, and deletion for
 * its owner.
 */
export function SpaceSettingsPanel({
  space,
  lone = false,
  onRename,
  onDelete,
  onLeft,
  onClose,
  onBusyChange,
  onUpgrade,
  onPauseSpace,
  onResumeSpace,
}: {
  space: SettingsSpace;
  /** The only Space follows the account, so its overrides show only once one was customized. */
  lone?: boolean;
  onRename: (name: string, client: RpcClient) => Promise<void>;
  onDelete: () => Promise<void>;
  /** After leaving, with the space the server moved this person to. */
  onLeft: (activeSpaceId: string) => void;
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
  /** Opens billing, offered when a size above the plan is picked. */
  onUpgrade?: () => void;
  /** Stops the Space's runs and replies; both arrive only where the member may pause. */
  onPauseSpace?: (client: RpcClient) => Promise<void>;
  onResumeSpace?: (client: RpcClient) => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const nameId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [previousName, setPreviousName] = useState(space.name);
  if (previousName !== space.name) {
    setPreviousName(space.name);
    if (draft?.trim() === previousName) setDraft(null);
  }
  const rename = useSave({
    save: (name: string, client) => onRename(name, client),
    onSaved: () => setDraft(null),
    failed: t`Could not rename space`,
  });
  const pause = useSave({
    save: (_, client) => onPauseSpace?.(client) ?? Promise.resolve(),
    onSaved: () => setConfirmingPause(false),
    failed: t`Could not pause space`,
  });
  const resume = useSave({
    save: (_, client) => onResumeSpace?.(client) ?? Promise.resolve(),
    failed: t`Could not resume space`,
  });
  const pending = rename.pending;
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingPause, setConfirmingPause] = useState(false);
  const [exportingBots, setExportingBots] = useState(false);
  const [overridesBusy, setOverridesBusy] = useState(false);
  // `botCount` also counts archived bots, which the export does not list.
  const queries = useSpaceQueries();
  const hasBotsToExport = (useQuery(queries.bots.list.queryOptions()).data ?? []).length > 0;
  // A rename in flight, or the export dialog that shows its own outcome, holds this one open, so
  // a failure is shown, not lost on leaving.
  const busy = pending || overridesBusy || exportingBots || pause.pending || resume.pending;
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  function save() {
    if (pending || draft === null) return;
    const trimmed = draft.trim();
    if (!trimmed || trimmed === space.name) {
      setDraft(null);
      rename.reset();
      return;
    }
    rename.run(trimmed);
  }

  const pausedOn = space.paused && space.pausedAt ? new Date(space.pausedAt) : null;
  const pausedWhen =
    pausedOn && !Number.isNaN(pausedOn.getTime())
      ? formatShortHistoryDate(pausedOn, new Date(), i18n.locale || "en")
      : null;

  return (
    <div className="space-y-8" data-testid="space-settings">
      {space.canRename ? (
        <SettingsGroup>
          <SettingsRow
            label={<Trans>Name</Trans>}
            labelFor={nameId}
            control={
              <Input
                id={nameId}
                className="w-56"
                maxLength={60}
                value={draft ?? space.name}
                disabled={pending}
                onChange={(event) => {
                  setDraft(event.target.value);
                  rename.reset();
                }}
                onBlur={save}
                onKeyDown={(event) => {
                  if (event.key === "Escape") event.stopPropagation();
                  // Enter or Escape that ends an IME composition is not a commit or cancel.
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") {
                    event.currentTarget.blur();
                  }
                  if (event.key === "Escape") {
                    setDraft(null);
                    rename.reset();
                  }
                }}
              />
            }
          />
        </SettingsGroup>
      ) : null}
      {space.canRename && (onPauseSpace || onResumeSpace) ? (
        <SettingsGroup title={<Trans>Space status</Trans>} data-testid="space-pause-settings">
          <SettingsRow
            label={space.paused ? <Trans>Paused</Trans> : <Trans>Running</Trans>}
            description={
              space.paused
                ? t`Bots are stopped. Resume to run routines and reply again.`
                : t`Bots run routines and reply on their own.`
            }
            control={
              space.paused ? (
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="resume-space"
                  disabled={busy}
                  onClick={() => resume.run()}
                >
                  <Trans>Resume space</Trans>
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="pause-space"
                  disabled={busy}
                  onClick={() => setConfirmingPause(true)}
                >
                  <Trans>Pause space</Trans>
                </Button>
              )
            }
          >
            {pausedWhen ? (
              <p className="text-body-sm text-muted-foreground">
                <Trans>Paused {pausedWhen}</Trans>
              </p>
            ) : null}
          </SettingsRow>
        </SettingsGroup>
      ) : null}
      <SpaceMembersSettings space={space} onLeft={onLeft} />
      {space.canRename ? <SpaceBrowserSetting /> : null}
      {space.canRename ? <SpaceBrowserSyncSetting /> : null}
      <SpacePolicySettings spaceId={space.id} />
      <SpaceSettingOverrides
        hideUntilCustomized={lone}
        onUpgrade={onUpgrade}
        ownsSpace={space.canRename}
        onClose={onClose}
        onBusyChange={setOverridesBusy}
      />
      {hasBotsToExport ? (
        <SettingsGroup>
          <SettingsRow
            label={<Trans>Bots</Trans>}
            control={
              <Button
                variant="secondary"
                size="sm"
                aria-label={t`Export bots`}
                onClick={() => setExportingBots(true)}
              >
                <Trans>Export</Trans>
              </Button>
            }
          />
        </SettingsGroup>
      ) : null}
      {exportingBots ? (
        <ExportBotsDialog spaceId={space.id} onClose={() => setExportingBots(false)} />
      ) : null}
      {space.canDelete ? (
        // A setting still saving would race the deletion.
        <Button
          variant="destructive-secondary"
          disabled={busy}
          onClick={() => setConfirmingDelete(true)}
        >
          <Trash2 data-icon="inline-start" />
          <Trans>Delete space</Trans>
        </Button>
      ) : null}
      {confirmingDelete ? (
        <DeleteSpaceDialog
          space={space}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={onDelete}
        />
      ) : null}
      {confirmingPause ? (
        <ConfirmDialog
          onCancel={() => setConfirmingPause(false)}
          variant="default"
          title={<Trans>Pause {space.name}?</Trans>}
          description={
            <Trans>
              Bots stop running routines and replying. Chats, pages and settings stay readable, and
              you can resume anytime.
            </Trans>
          }
          confirmLabel={pause.pending ? <Trans>Pausing…</Trans> : <Trans>Pause space</Trans>}
          busy={pause.pending}
          onConfirm={() => pause.run()}
        />
      ) : null}
    </div>
  );
}
