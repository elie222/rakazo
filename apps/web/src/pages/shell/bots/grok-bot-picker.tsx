import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import {
  AGENT_IMPORT_MAX_BATCH,
  AGENT_IMPORT_MAX_TOTAL_LENGTH,
  GROK_BOT_EXPORT_MAX_LENGTH,
} from "@rakazo/contracts";
import { AGENT_IMPORT_NOT_FOUND, newClientId } from "@rakazo/core";
import { Button, Checkbox, Label } from "@rakazo/ui-web";
import { Check, ChevronRight } from "lucide-react";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { useMemo } from "react";
import { agentImportErrorText, grokBotErrorText } from "../../../lib/bots/agent-import-errors";
import { useSave } from "../../../lib/query/query";
import type { ExportedBot, GrokBatch } from "./use-agent-import-source";

/**
 * Every Bot in an export starts ticked and imports in one go with what a review ticks by
 * default; a Bot opened on its own gets the full review. When some are refused, the list
 * stays with the imported ones done and why each other one was not.
 */
export function GrokBotPicker({
  bots,
  path,
  notExport,
  importLabel,
  errorText = agentImportErrorText,
  stayOpen = false,
  batch,
  setBatch,
  keys,
  busy,
  onReview,
  onCreatingChange,
  onImported,
  onError,
}: {
  bots: readonly ExportedBot[];
  path: string;
  /** What a single import of this kind says when the file is not an export. */
  notExport: string;
  /** The import button's words for this many, when not Grok Bot's. */
  importLabel?: (count: number) => ReactNode;
  errorText?: (error: unknown) => string | undefined;
  /**
   * Kept open after an import until every Bot that can be imported is, or Done; Import waits
   * while the ticked ones are more than one request carries.
   */
  stayOpen?: boolean;
  batch: GrokBatch;
  setBatch: Dispatch<SetStateAction<GrokBatch>>;
  /** One import key per Bot, so a retried import returns the bot it made. */
  keys: RefObject<Map<string, string>>;
  busy: boolean;
  onReview: (bot: ExportedBot) => void;
  onCreatingChange: (creating: boolean) => void;
  /** Once the import is finished, with the first bot it made. */
  onImported: (first: Bot) => void;
  onError: (err: unknown) => void;
}) {
  const { t } = useLingui();
  const rows = useMemo(() => bots.map((bot) => ({ bot, id: bot.id })), [bots]);
  const contentOf = new Map(rows.map(({ id, bot }) => [id, bot.content]));
  // The same localized words a single import shows for this refusal.
  const refusalText = (result: { error: string; data?: Record<string, unknown> }) =>
    result.error === AGENT_IMPORT_NOT_FOUND ? notExport : (errorText(result) ?? result.error);
  const importable = rows.filter(({ bot }) => bot.refusal === undefined);
  const picked = importable.filter(({ id }) => !batch.unpicked.has(id) && !batch.created.has(id));
  const first = rows.map(({ id }) => batch.created.get(id)).find(Boolean);
  const keyFor = (id: string) => {
    const known = keys.current.get(id);
    if (known) return known;
    const key = newClientId();
    keys.current.set(id, key);
    return key;
  };
  const importBots = useSave({
    save: (sent: string[], client) =>
      sent.length
        ? client.bots.importMany({
            agents: sent.map((id) => ({
              importKey: keyFor(id),
              files: [{ path, content: contentOf.get(id)! }],
            })),
          })
        : Promise.resolve([]),
    onSaved: (results, sent) => {
      onCreatingChange(false);
      const created = new Map(batch.created);
      // Bots of this export not in this request keep why they were refused before.
      const reasons = new Map(
        [...batch.reasons].filter(
          ([id]) => rows.some((row) => row.id === id) && !picked.some((row) => row.id === id),
        ),
      );
      for (const { id, bot } of picked) {
        if (bot.content.length > GROK_BOT_EXPORT_MAX_LENGTH)
          reasons.set(id, grokBotErrorText("too_large"));
      }
      results.forEach((result, index) => {
        const id = sent[index]!;
        if ("bot" in result) created.set(id, result.bot);
        else reasons.set(id, refusalText(result));
      });
      setBatch((current) => ({ ...current, created, reasons }));
      const made = rows.map(({ id }) => created.get(id)).find(Boolean);
      const left = importable.some(({ id }) => !created.has(id));
      if (reasons.size === 0 && !(stayOpen && left) && made) onImported(made);
    },
    onFailed: (err) => {
      onCreatingChange(false);
      onError(err);
    },
  });
  const importing = importBots.pending;
  const sendable = picked.filter(({ bot }) => bot.content.length <= GROK_BOT_EXPORT_MAX_LENGTH);
  const tooMuch =
    stayOpen &&
    (sendable.length > AGENT_IMPORT_MAX_BATCH ||
      sendable.reduce((sum, { bot }) => sum + bot.content.length, 0) >
        AGENT_IMPORT_MAX_TOTAL_LENGTH);

  function importPicked() {
    if (importing || tooMuch) return;
    onCreatingChange(true);
    importBots.run(sendable.map(({ id }) => id));
  }

  return (
    <section data-testid="agent-import-grok-bots" className="mt-5">
      <ul className="divide-y divide-border/60">
        {rows.map(({ bot, id }, index) => {
          const done = batch.created.has(id);
          const reason = bot.refusal ?? batch.reasons.get(id);
          return (
            <li key={`${bot.name}:${index}`} className="flex items-center gap-3 py-1">
              <Label className="min-h-9 min-w-0 flex-1 gap-3 font-normal text-body text-foreground">
                {done ? (
                  <Check
                    aria-label={t`Imported`}
                    size={16}
                    strokeWidth={1.8}
                    className="shrink-0 text-success"
                  />
                ) : (
                  <Checkbox
                    checked={bot.refusal === undefined && !batch.unpicked.has(id)}
                    disabled={importing || bot.refusal !== undefined}
                    onCheckedChange={(checked) =>
                      setBatch((current) => {
                        const unpicked = new Set(current.unpicked);
                        if (checked) unpicked.delete(id);
                        else unpicked.add(id);
                        return { ...current, unpicked };
                      })
                    }
                  />
                )}
                <span className="min-w-0">
                  <span className="block truncate" dir="auto">
                    {bot.name}
                  </span>
                  {reason ? (
                    <span className="block text-body-sm text-destructive">{reason}</span>
                  ) : null}
                </span>
              </Label>
              {done || bot.refusal !== undefined ? null : (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t`Review ${bot.name}`}
                  disabled={busy || importing}
                  onClick={() => onReview(bot)}
                >
                  <ChevronRight size={16} strokeWidth={1.8} className="rtl:rotate-180" />
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {tooMuch ? (
        <p className="mt-3 text-body-sm text-muted-foreground">
          <Trans>Too many for one import. Untick some, then import the rest after.</Trans>
        </p>
      ) : null}
      {importable.length === 0 ? null : (
        <div className="mt-4 flex justify-end">
          {picked.length === 0 && first ? (
            <Button onClick={() => onImported(first)}>
              <Trans>Done</Trans>
            </Button>
          ) : (
            <Button
              data-testid="agent-import-grok-import"
              disabled={busy || importing || picked.length === 0 || tooMuch}
              onClick={importPicked}
            >
              {importing ? (
                <Trans>Importing…</Trans>
              ) : importLabel ? (
                importLabel(picked.length)
              ) : (
                <Plural value={picked.length} one="Import # Bot" other="Import # Bots" />
              )}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
