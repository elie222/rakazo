import { Trans, useLingui } from "@lingui/react/macro";
import { formatFileSize } from "@rakazo/core";
import { Button, Progress, SectionHeading } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { ConfirmDialog } from "../ConfirmDialog";
import { Notice } from "../Notice";
import { SettingsCard } from "../settings/SettingsRows";

/** Settings > Usage: what the person's files take of the server's per-person limit. */
export function StorageUsage() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const { data } = useQuery({ ...queries.usage.storage.queryOptions(), staleTime: 60_000 });
  const [managing, setManaging] = useState(false);
  // Only servers that set a limit show it.
  if (!data?.limitBytes) return null;
  const used = formatFileSize(data.usedBytes);
  const limit = formatFileSize(data.limitBytes);
  const percent = Math.min(100, Math.round((data.usedBytes / data.limitBytes) * 100));
  const label = t`Storage`;
  return (
    <SettingsCard data-testid="storage-usage" className="mb-3">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-body font-medium text-foreground">{label}</span>
        <span className="min-w-0 truncate text-body-sm tabular-nums text-muted-foreground">
          {t`${used} of ${limit} used`}
        </span>
      </div>
      <Progress
        value={percent}
        aria-label={label}
        className={
          percent >= 100
            ? "mt-2 [&_[data-slot=progress-indicator]]:bg-destructive"
            : "mt-2 [&_[data-slot=progress-indicator]]:bg-link"
        }
      />
      <Button
        variant="outline"
        size="sm"
        className="mt-3"
        aria-expanded={managing}
        onClick={() => setManaging((open) => !open)}
      >
        {managing ? <Trans>Hide details</Trans> : <Trans>Manage storage</Trans>}
      </Button>
      {managing ? <StorageManager /> : null}
    </SettingsCard>
  );
}

/** What uses the person's storage across their Spaces, largest first, with a confirmed delete. */
function StorageManager() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const { data, error } = useQuery(queries.usage.storageBreakdown.queryOptions());
  const [toDelete, setToDelete] = useState<{ id: string; name: string; versions: number } | null>(
    null,
  );
  const remove = useSave({
    save: async (file: { id: string }, rpc) => {
      await rpc.usage.removeStoredFile({ artifactId: file.id });
    },
    stale: [
      queries.usage.storageBreakdown.key(),
      queries.usage.storage.key(),
      queries.artifacts.listSpace.key(),
    ],
    onSaved: () => setToDelete(null),
  });
  if (error && !data) {
    return (
      <Notice tone="error" className="mt-3">
        {errorText(error, t`Could not load storage details.`)}
      </Notice>
    );
  }
  if (!data) return null;
  const botName = (id: string | null) =>
    data.bots.find((bot) => bot.botId === id)?.name ?? t`Deleted bot`;
  return (
    <div data-testid="storage-manager" className="mt-4 space-y-4">
      <section>
        <SectionHeading as="h3" variant="label">
          <Trans>By bot</Trans>
        </SectionHeading>
        <p className="text-body-sm text-muted-foreground">
          <Trans>Totals only. Delete files under Largest files.</Trans>
        </p>
        <ul className="mt-1 space-y-1 text-body-sm">
          {data.bots.map((bot) => (
            <li key={bot.botId ?? "none"} className="flex justify-between gap-3">
              <span className="min-w-0 truncate">{bot.name ?? t`Deleted bot`}</span>
              <span className="flex shrink-0 gap-2 tabular-nums text-muted-foreground">
                <span>{formatFileSize(bot.bytes)}</span>
                <span>{t`${bot.files} files`}</span>
              </span>
            </li>
          ))}
          {data.homeBytes > 0 ? (
            <li className="flex justify-between gap-3">
              <span className="min-w-0">
                <Trans>Computer files and browser data</Trans>
                <span className="block text-muted-foreground">
                  <Trans>Can't be deleted here</Trans>
                </span>
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {formatFileSize(data.homeBytes)}
              </span>
            </li>
          ) : null}
          {data.keptBytes > 0 ? (
            <li className="flex justify-between gap-3">
              <span className="min-w-0">
                <Trans>Kept with chats</Trans>
                <span className="block text-muted-foreground">
                  <Trans>Can't be deleted here</Trans>
                </span>
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {formatFileSize(data.keptBytes)}
              </span>
            </li>
          ) : null}
          {data.sharedBytes > 0 ? (
            <li className="flex justify-between gap-3">
              <span className="min-w-0">
                <Trans>Shared files</Trans>
                <span className="block text-muted-foreground">
                  <Trans>Can't be deleted here</Trans>
                </span>
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {formatFileSize(data.sharedBytes)}
              </span>
            </li>
          ) : null}
        </ul>
      </section>
      <section>
        <SectionHeading as="h3" variant="label">
          <Trans>Largest files</Trans>
        </SectionHeading>
        {data.files.length === 0 ? (
          <p className="mt-1 text-body-sm text-muted-foreground">
            {data.keptBytes + data.sharedBytes > 0 ? (
              <Trans>No files to delete.</Trans>
            ) : (
              <Trans>No files yet.</Trans>
            )}
          </p>
        ) : (
          <ul className="mt-1 space-y-1">
            {data.files.map((file) => (
              <li key={file.id} className="flex items-center justify-between gap-3 text-body-sm">
                <span className="flex min-w-0 gap-2">
                  <span className="truncate">{file.name}</span>
                  <span className="shrink-0 text-muted-foreground">{botName(file.botId)}</span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="tabular-nums text-muted-foreground">
                    {formatFileSize(file.bytes)}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t`Delete ${file.name}`}
                    onClick={() => setToDelete(file)}
                  >
                    <Trans>Delete</Trans>
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {toDelete ? (
        <ConfirmDialog
          onCancel={() => {
            setToDelete(null);
            remove.reset();
          }}
          title={<Trans>Delete "{toDelete.name}"?</Trans>}
          description={
            toDelete.versions > 1 ? (
              <Trans>This deletes all {toDelete.versions} versions. This can't be undone.</Trans>
            ) : (
              <Trans>This can't be undone.</Trans>
            )
          }
          error={remove.error ? errorText(remove.error, t`Could not delete this file.`) : null}
          busy={remove.pending}
          onConfirm={() => remove.run(toDelete)}
          confirmLabel={remove.pending ? <Trans>Deleting…</Trans> : <Trans>Delete</Trans>}
        />
      ) : null}
    </div>
  );
}
