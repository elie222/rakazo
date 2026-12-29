import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Input } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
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
import { SpaceResponseStyle } from "./SpaceResponseStyle";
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
}) {
  const { t } = useLingui();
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
  const pending = rename.pending;
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [exportingBots, setExportingBots] = useState(false);
  const [overridesBusy, setOverridesBusy] = useState(false);
  // `botCount` also counts archived bots, which the export does not list.
  const queries = useSpaceQueries();
  const hasBotsToExport = (useQuery(queries.bots.list.queryOptions()).data ?? []).length > 0;
  // A rename in flight, or the export dialog that shows its own outcome, holds this one open, so
  // a failure is shown, not lost on leaving.
  const busy = pending || overridesBusy || exportingBots;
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
      <SpaceMembersSettings space={space} onLeft={onLeft} />
      {space.canRename ? <SpaceBrowserSetting /> : null}
      {space.canRename ? <SpaceBrowserSyncSetting /> : null}
      {space.canRename ? <SpaceResponseStyle /> : null}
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
    </div>
  );
}
