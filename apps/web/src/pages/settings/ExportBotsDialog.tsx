import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { ListedBot } from "@rakazo/contracts";
import { RAKAZO_BOTS_EXPORT_MAX } from "@rakazo/core";
import { Checkbox, Label, SectionHeading, Spinner } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { recheckSessionOnUnauthorized, withSpaceHeaders } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";

/**
 * The Space's bots, all ticked, saved by the server as one .zip holding each one's Export file.
 * A group ticks or unticks its bots in one step.
 */
export function ExportBotsDialog({
  spaceId,
  onClose,
  onPendingChange,
}: {
  spaceId: string;
  onClose: () => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const bots = useQuery(queries.bots.list.queryOptions()).data ?? [];
  const groups = (useQuery(queries.groups.list.queryOptions()).data ?? [])
    .map((group) => ({
      ...group,
      botIds: group.members
        .map((member) => member.botId)
        .filter((id) => bots.some((bot) => bot.id === id)),
    }))
    .filter((group) => group.botIds.length > 0);
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const ticked = bots.filter((bot) => !unticked.has(bot.id));
  const max = RAKAZO_BOTS_EXPORT_MAX;
  const tooMany = ticked.length > max;
  // Aborted when the dialog goes, so a late answer never downloads.
  const scope = useRef<AbortController | null>(null);
  useEffect(() => {
    const current = new AbortController();
    scope.current = current;
    return () => current.abort();
  }, []);
  const exporting = useSave({
    save: async (chosen: ListedBot[]) => {
      const signal = scope.current?.signal;
      const response = await fetch("/api/bots/export", {
        method: "POST",
        headers: withSpaceHeaders({ "content-type": "application/json" }, spaceId),
        credentials: "include",
        body: JSON.stringify({ botIds: chosen.map((bot) => bot.id) }),
        signal,
      });
      if (!response.ok) {
        recheckSessionOnUnauthorized(response.status);
        if (response.status !== 422) throw new Error();
        // A refusal names every bot that was left out, and why.
        const refused = (await response.json()) as { tooLarge: string[]; failed: string[] };
        const tooLarge = refused.tooLarge.join(", ");
        const failed = refused.failed.join(", ");
        throw new Error(
          [
            tooLarge ? t`Too large to export: ${tooLarge}.` : "",
            failed ? t`Could not export ${failed}.` : "",
          ]
            .filter(Boolean)
            .join(" "),
        );
      }
      const { token } = (await response.json()) as { token: string };
      if (signal?.aborted) return;
      // A link, not the bytes, so the browser or Electron saves the file itself.
      const link = document.createElement("a");
      link.href = `/api/bots/export?token=${encodeURIComponent(token)}`;
      link.download = "";
      link.click();
    },
    onSaved: onClose,
  });
  useEffect(() => {
    onPendingChange(exporting.pending);
    return () => onPendingChange(false);
  }, [exporting.pending, onPendingChange]);

  function tick(ids: readonly string[], checked: boolean) {
    setUnticked((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (checked) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }

  const row = (key: string, label: string, ids: readonly string[]) => {
    const count = ids.filter((id) => !unticked.has(id)).length;
    return (
      <li key={key}>
        <Label className="min-h-9 gap-3 font-normal text-body text-foreground">
          <Checkbox
            checked={count === ids.length}
            indeterminate={count > 0 && count < ids.length}
            disabled={exporting.pending}
            onCheckedChange={(checked) => tick(ids, checked)}
          />
          <span className="min-w-0 truncate" dir="auto">
            {label}
          </span>
        </Label>
      </li>
    );
  };

  return (
    <ConfirmDialog
      variant="default"
      title={<Trans>Export bots</Trans>}
      busy={exporting.pending}
      confirmDisabled={ticked.length === 0 || tooMany}
      error={exporting.error ? errorText(exporting.error) : null}
      confirmLabel={
        <>
          {exporting.pending ? <Spinner aria-hidden /> : null}
          <Plural value={ticked.length} one="Export # bot" other="Export # bots" />
        </>
      }
      onCancel={onClose}
      onConfirm={() => exporting.run(ticked)}
    >
      {tooMany ? (
        <p className="text-body-sm text-muted-foreground">{t`Choose at most ${max} bots at a time.`}</p>
      ) : null}
      <div data-testid="export-bots" className="max-h-80 space-y-3 overflow-y-auto">
        {groups.length > 0 ? (
          <section>
            <SectionHeading>
              <Trans>Groups</Trans>
            </SectionHeading>
            <ul>{groups.map((group) => row(group.id, group.name, group.botIds))}</ul>
          </section>
        ) : null}
        <section>
          {groups.length > 0 ? (
            <SectionHeading>
              <Trans>Bots</Trans>
            </SectionHeading>
          ) : null}
          <ul>{bots.map((bot) => row(bot.id, bot.name, [bot.id]))}</ul>
        </section>
      </div>
    </ConfirmDialog>
  );
}
