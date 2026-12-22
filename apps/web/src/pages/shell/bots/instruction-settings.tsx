import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { ListedBot } from "@rakazo/contracts";
import { BOT_INSTRUCTIONS_MAX_LENGTH } from "@rakazo/contracts";
import { Button, Disclosure, Textarea } from "@rakazo/ui-web";
import { Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web/components/ui/popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { History } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Notice } from "../../../components/Notice";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";

type Change = { kind: "edit" } | { kind: "restore"; versionId: string } | { kind: "reload" };

export function InstructionSettings({
  bot,
  canEdit = true,
}: {
  bot: ListedBot;
  canEdit?: boolean;
}) {
  const { i18n, t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const detailOptions = queries.bots.get.queryOptions({ input: { botId: bot.id } });
  const { data: detail, error: detailError, refetch } = useQuery(detailOptions);
  const history = detail?.instructionHistory;
  const detailOwnsInstructions = bot.instructions.length === 0;
  const lastRosterKey = useRef(`${bot.updatedAt}\0${bot.instructions}`);
  useEffect(() => {
    const nextKey = `${bot.updatedAt}\0${bot.instructions}`;
    if (lastRosterKey.current === nextKey) return;
    lastRosterKey.current = nextKey;
    void refetch();
  }, [bot.updatedAt, bot.instructions, refetch]);
  const id = useId();
  const initialSource = detailOwnsInstructions ? (detail ?? bot) : bot;
  const [previousBot, setPreviousBot] = useState(bot);
  const [previousDetail, setPreviousDetail] = useState(detail);
  const [current, setCurrent] = useState(initialSource);
  const [baseline, setBaseline] = useState(initialSource.instructions);
  const [instructions, setInstructions] = useState(initialSource.instructions);
  const [conflict, setConflict] = useState(false);
  if (instructions === current.instructions && instructions !== baseline) {
    setBaseline(instructions);
  }
  if (detailOwnsInstructions && detail !== previousDetail) {
    setPreviousDetail(detail);
    if (detail) {
      if (instructions === baseline) {
        setInstructions(detail.instructions);
        setBaseline(detail.instructions);
      }
      setCurrent(detail);
    }
  }
  if (bot !== previousBot) {
    setPreviousBot(bot);
    if (!detailOwnsInstructions) {
      if (instructions === baseline) {
        setInstructions(bot.instructions);
        setBaseline(bot.instructions);
      }
      setCurrent(bot);
    }
  }
  const change = useSave({
    save: (input: Change, rpc) =>
      input.kind === "restore"
        ? rpc.bots.restoreInstructions({
            botId: bot.id,
            versionId: input.versionId,
            expectedInstructions: current.instructions,
          })
        : input.kind === "reload"
          ? rpc.bots.get({ botId: bot.id })
          : rpc.bots.update({ botId: bot.id, instructions, expectedInstructions: baseline }),
    stale: (input) => (input.kind === "reload" ? [] : [queries.bots.list.key()]),
    onSaved: async (updated) => {
      await queryClient.cancelQueries({ queryKey: detailOptions.queryKey });
      queryClient.setQueryData(detailOptions.queryKey, updated);
      setConflict(false);
      setCurrent(updated);
      setInstructions(updated.instructions);
      setBaseline(updated.instructions);
    },
    onFailed: (error) => {
      if (error instanceof ORPCError && error.code === "CONFLICT") setConflict(true);
    },
  });
  const pending = change.pending;
  const ready = detail !== undefined || bot.instructions.length > 0;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between pe-1">
        <label
          htmlFor={`${id}-instructions`}
          className="text-label font-medium text-muted-foreground"
        >
          <Trans>Instructions</Trans>
        </label>
        {history?.length ? (
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t`Instruction history`}
                  title={t`Instruction history`}
                />
              }
            >
              <History className="size-4 text-muted-foreground" />
            </PopoverTrigger>
            <PopoverContent
              align="end"
              className="max-h-96 overflow-y-auto"
              aria-label={t`Instruction history`}
            >
              {history.map((version) => (
                <div key={version.id} className="mt-2 text-body">
                  <Disclosure
                    summary={
                      <span className="inline-flex flex-wrap gap-x-2">
                        <span>
                          {new Date(version.createdAt).toLocaleString(i18n.locale || "en")}
                        </span>
                        <span className="text-muted-foreground">{version.reason}</span>
                      </span>
                    }
                  >
                    <pre className="whitespace-pre-wrap">{version.instructions}</pre>
                  </Disclosure>
                  <Button
                    variant="outline"
                    disabled={pending || !canEdit}
                    onClick={() => change.run({ kind: "restore", versionId: version.id })}
                  >
                    <Trans>Restore</Trans>
                  </Button>
                </div>
              ))}
            </PopoverContent>
          </Popover>
        ) : null}
      </div>
      <Textarea
        id={`${id}-instructions`}
        className="min-h-20 max-h-96 resize-none field-sizing-content"
        value={instructions}
        maxLength={BOT_INSTRUCTIONS_MAX_LENGTH}
        disabled={pending || !ready || !canEdit}
        onChange={(event) => setInstructions(event.target.value)}
        onBlur={() => {
          if (ready && canEdit && !conflict && instructions !== current.instructions)
            change.run({ kind: "edit" });
        }}
      />
      {change.error ? (
        <p className="text-body text-destructive">{errorText(change.error)}</p>
      ) : detailOwnsInstructions && !detail && detailError ? (
        <Notice tone="error">
          <div className="flex items-center justify-between gap-2">
            <span>{errorText(detailError)}</span>
            <Button variant="outline" size="xs" onClick={() => void refetch()}>
              <Trans>Retry</Trans>
            </Button>
          </div>
        </Notice>
      ) : null}
      {conflict ? (
        <Button variant="outline" disabled={pending} onClick={() => change.run({ kind: "reload" })}>
          <Trans>Reload</Trans>
        </Button>
      ) : null}
    </div>
  );
}
