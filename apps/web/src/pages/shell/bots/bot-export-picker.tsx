import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { Bot, GROK_BOT_EXPORT_PATH, Group } from "@rakazo/contracts";
import {
  AGENT_IMPORT_MAX_BATCH,
  AGENT_IMPORT_MAX_TOTAL_LENGTH,
  GROK_BOT_EXPORT_MAX_LENGTH,
  RAKAZO_BOT_EXPORT_PATH,
} from "@rakazo/contracts";
import type { GrokBotGroup, ResolvedGrokBotGroup } from "@rakazo/core";
import {
  AGENT_IMPORT_NOT_FOUND,
  newClientId,
  resolveGrokBotGroups,
  restoreGrokBotGroups,
} from "@rakazo/core";
import { Button, Checkbox, DialogFooter, FieldError, Label, SectionHeading } from "@rakazo/ui-web";
import { Check, ChevronRight } from "lucide-react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useMemo } from "react";
import {
  agentImportErrorText,
  grokBotErrorText,
  rakazoExportErrorText,
  rakazoImportErrorText,
} from "../../../lib/bots/agent-import-errors";
import { useSave } from "../../../lib/query/query";
import type { ExportBatch, ExportedBot } from "./use-agent-import-source";

/**
 * Every Bot in an export starts ticked and imports in one go with what a review ticks by
 * default; a Bot opened on its own gets the full review. When some are refused, the list
 * stays with the imported ones done and why each other one was not.
 */
export function BotExportPicker({
  bots,
  groups = [],
  path,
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
  groups?: readonly GrokBotGroup[];
  path: typeof GROK_BOT_EXPORT_PATH | typeof RAKAZO_BOT_EXPORT_PATH;
  batch: ExportBatch;
  setBatch: Dispatch<SetStateAction<ExportBatch>>;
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
  const rakazo = path === RAKAZO_BOT_EXPORT_PATH;
  const importable = bots.filter((bot) => bot.refusal === undefined);
  const picked = importable.filter(({ id }) => !batch.unpicked.has(id) && !batch.created.has(id));
  const first = bots.map(({ id }) => batch.created.get(id)).find(Boolean);
  const previewGroups = useMemo(() => {
    if (groups.length === 0) return [];
    const available = new Map<string, { id: string; name: string }>();
    for (const bot of importable) {
      if (batch.created.has(bot.id) || !batch.unpicked.has(bot.id)) {
        available.set(bot.id, { id: bot.id, name: bot.name });
      }
    }
    return resolveGrokBotGroups(groups, bots, available);
  }, [groups, bots, importable, batch.created, batch.unpicked]);
  const pickedGroups = previewGroups.filter(
    (group) =>
      group.status === "ready" &&
      !batch.unpickedGroups.has(group.key) &&
      !batch.createdGroups.has(group.key),
  );
  const botNameByRowId = useMemo(() => new Map(bots.map((bot) => [bot.id, bot.name])), [bots]);
  function groupPartialNote(group: ResolvedGrokBotGroup): string | null {
    if (group.status === "too_few_members") return t`Needs at least 2 imported bots.`;
    if (group.status === "too_many_members") return t`Groups can have at most 10 bots.`;
    const omitted = [...group.notImportedNames, ...group.missingMembers, ...group.ambiguousMembers];
    if (omitted.length === 0) return null;
    const names = omitted.join(", ");
    return t`Without ${names}`;
  }
  function refusalText(result: { error: string; data?: Record<string, unknown> }): string {
    if (result.error === AGENT_IMPORT_NOT_FOUND) {
      return (rakazo ? rakazoExportErrorText : grokBotErrorText)("not_export");
    }
    return (rakazo ? rakazoImportErrorText : agentImportErrorText)(result) ?? result.error;
  }
  const keyFor = (id: string) => {
    const known = keys.current.get(id);
    if (known) return known;
    const key = newClientId();
    keys.current.set(id, key);
    return key;
  };
  const importBots = useSave({
    save: async (request: { sent: ExportedBot[]; selectedGroupKeys: Set<string> }, client) => {
      const botResults = request.sent.length
        ? await client.bots.importMany({
            agents: request.sent.map(({ id, content }) => ({
              importKey: keyFor(id),
              files: [{ path, content }],
            })),
          })
        : [];
      const created = new Map(batch.created);
      botResults.forEach((result, index) => {
        if ("bot" in result) created.set(request.sent[index]!.id, result.bot);
      });
      if (groups.length === 0 || request.selectedGroupKeys.size === 0) {
        return {
          botResults,
          groupOutcome: {
            resolvedGroups: [] as ResolvedGrokBotGroup[],
            createdGroups: new Map<string, Group>(),
            failedGroups: new Map<
              string,
              {
                kind: "too_few" | "too_many" | "rpc";
                result?: { error: string; data?: Record<string, unknown> };
              }
            >(),
            hadPartialGroup: false,
          },
          groupError: undefined as unknown,
        };
      }
      const createdSummary = new Map(
        [...created.entries()].map(([rowId, bot]) => [rowId, { id: bot.id, name: bot.name }]),
      );
      try {
        const groupOutcome = await restoreGrokBotGroups({
          groups,
          bots,
          createdBots: createdSummary,
          existingCreatedGroups: batch.createdGroups,
          selectedGroupKeys: request.selectedGroupKeys,
          importGroups: (chunk) => client.bots.importGroups({ groups: chunk }),
        });
        return { botResults, groupOutcome, groupError: undefined as unknown };
      } catch (groupError) {
        return {
          botResults,
          groupOutcome: {
            resolvedGroups: [] as ResolvedGrokBotGroup[],
            createdGroups: new Map<string, Group>(),
            failedGroups: new Map<
              string,
              {
                kind: "too_few" | "too_many" | "rpc";
                result?: { error: string; data?: Record<string, unknown> };
              }
            >(),
            hadPartialGroup: false,
          },
          groupError,
        };
      }
    },
    onSaved: ({ botResults, groupOutcome, groupError }, request) => {
      onCreatingChange(false);
      const created = new Map(batch.created);
      // Bots of this export not in this request keep why they were refused before.
      const reasons = new Map(
        [...batch.reasons].filter(
          ([id]) => bots.some((bot) => bot.id === id) && !picked.some((row) => row.id === id),
        ),
      );
      for (const { id, content } of picked) {
        if (content.length > GROK_BOT_EXPORT_MAX_LENGTH)
          reasons.set(id, grokBotErrorText("too_large"));
      }
      botResults.forEach((result, index) => {
        const { id } = request.sent[index]!;
        if ("bot" in result) created.set(id, result.bot);
        else reasons.set(id, refusalText(result));
      });
      const createdGroups = new Map(batch.createdGroups);
      for (const [key, group] of groupOutcome.createdGroups) createdGroups.set(key, group);
      const groupReasons = new Map(
        [...batch.groupReasons].filter(
          ([key]) =>
            previewGroups.some((group) => group.key === key) && !request.selectedGroupKeys.has(key),
        ),
      );
      for (const [key, failure] of groupOutcome.failedGroups) {
        if (failure.kind === "too_few") groupReasons.set(key, t`Needs at least 2 imported bots.`);
        else if (failure.kind === "too_many")
          groupReasons.set(key, t`Groups can have at most 10 bots.`);
        else if (failure.result) groupReasons.set(key, refusalText(failure.result));
      }
      setBatch((current) => ({ ...current, created, reasons, createdGroups, groupReasons }));
      if (groupError) {
        onError(groupError);
        return;
      }
      const made = bots.map(({ id }) => created.get(id)).find(Boolean);
      const left = bots.some(({ id }) => !created.has(id));
      if (
        made &&
        reasons.size === 0 &&
        groupReasons.size === 0 &&
        !groupOutcome.hadPartialGroup &&
        (!rakazo || !left)
      ) {
        onImported(made);
      }
    },
    onFailed: (err) => {
      onCreatingChange(false);
      onError(err);
    },
  });
  const importing = importBots.pending;
  const sendable = picked.filter(({ content }) => content.length <= GROK_BOT_EXPORT_MAX_LENGTH);
  const tooMuch =
    rakazo &&
    (sendable.length > AGENT_IMPORT_MAX_BATCH ||
      sendable.reduce((sum, { content }) => sum + content.length, 0) >
        AGENT_IMPORT_MAX_TOTAL_LENGTH);
  const canImport = sendable.length > 0 || pickedGroups.length > 0;

  function importPicked() {
    if (importing || tooMuch || !canImport) return;
    onCreatingChange(true);
    importBots.run({
      sent: sendable,
      selectedGroupKeys: new Set(pickedGroups.map((group) => group.key)),
    });
  }

  return (
    <section data-testid="agent-import-grok-bots" className="mt-5">
      <ul className="divide-y divide-border/60">
        {bots.map((bot, index) => {
          const { id } = bot;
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
      {previewGroups.length > 0 ? (
        <div data-testid="agent-import-grok-groups" className="mt-4 border-t border-border/60 pt-3">
          <SectionHeading variant="label" className="mb-1">
            <Trans>Groups</Trans>
          </SectionHeading>
          <ul className="divide-y divide-border/60">
            {previewGroups.map((group) => {
              const createdGroup = batch.createdGroups.get(group.key);
              const done = createdGroup !== undefined;
              const reason = batch.groupReasons.get(group.key);
              const note = groupPartialNote(group);
              const memberNames = createdGroup
                ? createdGroup.members.map((member) => member.name).join(", ")
                : group.importedBotIds
                    .map((rowId) => botNameByRowId.get(rowId))
                    .filter(Boolean)
                    .join(", ");
              const selectable = group.status === "ready";
              return (
                <li key={group.key} className="flex items-center gap-3 py-1">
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
                        checked={selectable && !batch.unpickedGroups.has(group.key)}
                        disabled={importing || !selectable}
                        onCheckedChange={(checked) =>
                          setBatch((current) => {
                            const unpickedGroups = new Set(current.unpickedGroups);
                            if (checked) unpickedGroups.delete(group.key);
                            else unpickedGroups.add(group.key);
                            return { ...current, unpickedGroups };
                          })
                        }
                      />
                    )}
                    <span className="min-w-0">
                      <span className="block truncate" dir="auto">
                        {group.name}
                      </span>
                      {memberNames ? (
                        <span
                          className="block truncate text-body-sm text-muted-foreground"
                          dir="auto"
                        >
                          {memberNames}
                        </span>
                      ) : null}
                      {reason ? (
                        <FieldError>{reason}</FieldError>
                      ) : note ? (
                        <span className="block text-body-sm text-muted-foreground">{note}</span>
                      ) : null}
                    </span>
                  </Label>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {tooMuch ? (
        <p className="mt-3 text-body-sm text-muted-foreground">
          <Trans>Too many for one import. Untick some, then import the rest after.</Trans>
        </p>
      ) : null}
      {importable.length === 0 ? null : (
        <DialogFooter className="mt-4">
          {first && (rakazo || (!canImport && picked.length === 0)) ? (
            <Button
              variant={canImport ? "outline" : "default"}
              disabled={busy || importing}
              onClick={() => onImported(first)}
            >
              <Trans>Done</Trans>
            </Button>
          ) : null}
          {canImport || !first ? (
            <Button
              data-testid="agent-import-grok-import"
              disabled={busy || importing || !canImport || tooMuch}
              onClick={importPicked}
            >
              {importing ? (
                <Trans>Importing…</Trans>
              ) : rakazo ? (
                <Plural value={picked.length} one="Import # bot" other="Import # bots" />
              ) : picked.length > 0 ? (
                <Plural value={picked.length} one="Import # Bot" other="Import # Bots" />
              ) : (
                <Plural
                  value={pickedGroups.length}
                  one="Restore # group"
                  other="Restore # groups"
                />
              )}
            </Button>
          ) : null}
        </DialogFooter>
      )}
    </section>
  );
}
