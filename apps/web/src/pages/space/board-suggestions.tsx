import { Trans, useLingui } from "@lingui/react/macro";
import type { BoardSuggestionSetupProps } from "@rakazo/chat-ui/board-suggestions";
import { useBoardSuggestionEdit, useBoardSuggestionSetup } from "@rakazo/chat-ui/board-suggestions";
import type {
  BoardSuggestion,
  BoardSuggestionConfig,
  BoardSuggestionResolve,
  Bot,
  TicketPriority,
} from "@rakazo/contracts";
import { TICKET_PRIORITIES } from "@rakazo/contracts";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  Label,
  OptionSelect,
  SectionHeading,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Notice } from "../../components/Notice";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { useTicketPriorityLabels } from "./ticket-priority";

export function BoardSuggestions({ bots }: { bots: Bot[] }) {
  const { t } = useLingui();
  const priorities = useTicketPriorityLabels();
  const queries = useSpaceQueries();
  const config = useQuery(queries.boards.suggestionConfig.queryOptions());
  const suggestions = useQuery(queries.boards.suggestions.queryOptions());
  const connections = useQuery(queries.connections.list.queryOptions());
  const [editing, setEditing] = useState<BoardSuggestion | null>(null);
  const resolve = useSave({
    save: (input: BoardSuggestionResolve, rpc) => rpc.boards.resolveSuggestion(input),
    stale: [queries.boards.suggestions.key(), queries.tickets.list.key()],
    onSaved: () => setEditing(null),
    onFailed: (error) => toast.error(errorText(error)),
  });
  const failure = config.error ?? suggestions.error ?? connections.error;
  if (failure) return <Notice tone="error">{errorText(failure)}</Notice>;
  if (config.isPending || suggestions.isPending || connections.isPending)
    return <Trans>Loading…</Trans>;
  const rows = suggestions.data ?? [];
  return (
    <section aria-label={t`Suggestions`} className="mx-auto flex max-w-3xl flex-col gap-4">
      <SuggestionSetup
        key={JSON.stringify(config.data)}
        saved={config.data ?? null}
        bots={bots}
        connections={connections.data ?? []}
      />
      <p className="text-sm text-muted-foreground">
        <Trans>
          Suggestions are private to you. Accepting one adds a task to this Space’s shared Board.
        </Trans>
      </p>
      {rows.length === 0 ? (
        <p className="py-8 text-center text-muted-foreground">
          <Trans>No suggestions yet</Trans>
        </p>
      ) : (
        rows.map((suggestion) => (
          <article key={suggestion.id} className="rounded-lg border p-4">
            <SectionHeading as="h2" variant="title">
              {suggestion.title}
            </SectionHeading>
            <p className="mt-1 whitespace-pre-wrap text-sm">{suggestion.description}</p>
            <p className="mt-2 text-sm text-muted-foreground">{suggestion.reason}</p>
            <p className="text-sm text-muted-foreground">
              <Trans>Priority</Trans>: {priorities[suggestion.priority]}
            </p>
            <p className="mt-2 text-sm text-muted-foreground">
              <Trans>Source</Trans>:{" "}
              {suggestion.sourceUrl ? (
                <a
                  className="underline"
                  href={suggestion.sourceUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  {suggestion.sourceLabel}
                </a>
              ) : (
                suggestion.sourceLabel
              )}
            </p>
            {suggestion.dueAt ? (
              <p className="text-sm text-muted-foreground">
                <Trans>Due</Trans>: {new Date(suggestion.dueAt).toLocaleString()}
              </p>
            ) : null}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={resolve.pending}
                onClick={() => resolve.run({ id: suggestion.id, action: "accept" })}
              >
                <Trans>Accept</Trans>
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={resolve.pending}
                onClick={() => setEditing(suggestion)}
              >
                <Trans>Edit & accept</Trans>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={resolve.pending}
                onClick={() => resolve.run({ id: suggestion.id, action: "snooze", hours: 24 })}
              >
                <Trans>Snooze 1 day</Trans>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={resolve.pending}
                onClick={() => resolve.run({ id: suggestion.id, action: "dismiss" })}
              >
                <Trans>Dismiss</Trans>
              </Button>
            </div>
          </article>
        ))
      )}
      {editing ? (
        <EditSuggestion
          key={editing.id}
          suggestion={editing}
          bots={bots}
          pending={resolve.pending}
          onClose={() => setEditing(null)}
          onAccept={resolve.run}
        />
      ) : null}
    </section>
  );
}

function SuggestionSetup(props: BoardSuggestionSetupProps) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const setup = useBoardSuggestionSetup(props);
  const save = useSave({
    save: (input: BoardSuggestionConfig, rpc) => rpc.boards.configureSuggestions(input),
    stale: [queries.boards.suggestionConfig.key()],
    onFailed: (error) => toast.error(errorText(error)),
  });
  return (
    <div className="rounded-lg border p-4">
      <SectionHeading as="h2" variant="title">
        <Trans>Daily suggestions</Trans>
      </SectionHeading>
      <p className="my-2 text-sm text-muted-foreground">
        <Trans>
          Choose your private bot and the accounts it may check. It reviews unfinished work and
          selected read-only sources once a day, using your model allowance.
        </Trans>
      </p>
      {setup.privateBots.length ? (
        <Field>
          <FieldLabel>
            <Trans>Bot</Trans>
          </FieldLabel>
          <OptionSelect
            aria-label={t`Bot`}
            value={setup.botId}
            onValueChange={setup.setBot}
            options={setup.privateBots.map((bot) => ({ value: bot.id, label: bot.name }))}
          />
        </Field>
      ) : (
        <Notice tone="error">
          <Trans>Choose a bot with private conversations to enable suggestions.</Trans>
        </Notice>
      )}
      <fieldset className="my-3 space-y-2">
        <legend className="text-sm font-medium">
          <Trans>Connected sources</Trans>
        </legend>
        {setup.available.map((connection) => (
          <Label className="flex items-center gap-2 text-sm" key={connection.id}>
            <Checkbox
              checked={setup.connectionIds.includes(connection.id)}
              onCheckedChange={(checked) => setup.toggleConnection(connection.id, checked)}
            />
            {connection.displayName}
          </Label>
        ))}
        {setup.available.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <Trans>
              Connect apps to include their information. The bot can still review its unfinished
              work.
            </Trans>
          </p>
        ) : null}
      </fieldset>
      <div className="flex gap-2">
        <Button disabled={save.pending || !setup.canEnable} onClick={() => save.run(setup.input)}>
          {props.saved?.enabled ? <Trans>Save sources</Trans> : <Trans>Enable suggestions</Trans>}
        </Button>
        {props.saved?.enabled ? (
          <Button
            variant="secondary"
            disabled={save.pending}
            onClick={() => save.run({ ...setup.input, enabled: false })}
          >
            <Trans>Pause</Trans>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function EditSuggestion({
  suggestion,
  bots,
  pending,
  onClose,
  onAccept,
}: {
  suggestion: BoardSuggestion;
  bots: Bot[];
  pending: boolean;
  onClose: () => void;
  onAccept: (input: BoardSuggestionResolve) => void;
}) {
  const { t } = useLingui();
  const {
    title,
    setTitle,
    description,
    setDescription,
    owner,
    setOwner,
    priority,
    setPriority,
    ownerBots,
    canAccept,
    input,
  } = useBoardSuggestionEdit(suggestion, bots);
  const priorities = useTicketPriorityLabels();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Edit suggestion</Trans>
          </DialogTitle>
        </DialogHeader>
        <Field>
          <FieldLabel>
            <Trans>Title</Trans>
          </FieldLabel>
          <Input
            aria-label={t`Title`}
            value={title}
            maxLength={200}
            onChange={(event) => setTitle(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel>
            <Trans>Description</Trans>
          </FieldLabel>
          <Textarea
            aria-label={t`Description`}
            value={description}
            maxLength={3000}
            onChange={(event) => setDescription(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel>
            <Trans>Owner</Trans>
          </FieldLabel>
          <OptionSelect
            aria-label={t`Owner`}
            value={owner}
            onValueChange={setOwner}
            options={[
              { value: "", label: t`Unassigned` },
              ...ownerBots.map((bot) => ({ value: bot.id, label: bot.name })),
            ]}
          />
        </Field>
        <Field>
          <FieldLabel>
            <Trans>Priority</Trans>
          </FieldLabel>
          <OptionSelect<TicketPriority>
            aria-label={t`Priority`}
            value={priority}
            onValueChange={setPriority}
            options={TICKET_PRIORITIES.map((value) => ({ value, label: priorities[value] }))}
          />
        </Field>
        <p className="text-sm text-muted-foreground">
          <Trans>Accepting shares this task with the Space. Choosing a bot starts its work.</Trans>
        </p>
        <Button disabled={pending || !canAccept} onClick={() => onAccept(input)}>
          <Trans>Accept task</Trans>
        </Button>
      </DialogContent>
    </Dialog>
  );
}
