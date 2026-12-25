import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type {
  Bot,
  Ticket,
  TicketField,
  TicketFieldValue,
  TicketListScope,
  TicketPriority,
  TicketStatus,
} from "@rakazo/contracts";
import {
  parseTicketLaneFieldIds,
  TICKET_COMMENT_MAX_LENGTH,
  TICKET_DESCRIPTION_MAX_LENGTH,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  TICKET_TITLE_MAX_LENGTH,
  ticketInScope,
} from "@rakazo/contracts";
import { followStream } from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import {
  Button,
  buttonVariants,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  Spinner,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, MessageCircle, Plus, SlidersHorizontal, SquareKanban } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { IconTooltip } from "../../components/IconTooltip";
import { Notice } from "../../components/Notice";
import { AskBotButton } from "../../components/spaces/AskBotButton";
import { WindowChrome } from "../../components/WindowChrome";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorText } from "../../lib/query/user-error";
import { useAppRail } from "../shell/app-rail";
import { BoardFieldsDialog } from "./BoardFieldsDialog";
import { BoardColumns, TicketTable } from "./board-views";
import { TicketFieldInput } from "./TicketFieldInput";
import { parseRawTicketFieldValue, rawTicketFieldValue } from "./ticket-field-values";
import { useTicketPriorityLabels } from "./ticket-priority";
import { useTicketStatusLabels } from "./ticket-status";

type TicketChange = Pick<Ticket, "id"> &
  Partial<Pick<Ticket, "priority" | "status">> & {
    assigneeBotId?: string;
    archived?: boolean;
    fields?: Record<string, TicketFieldValue | null>;
  };

function withChange(ticket: Ticket, change: TicketChange): Ticket {
  const { fields, ...rest } = change;
  if (!fields) return { ...ticket, ...rest };
  const set = Object.entries({ ...ticket.fields, ...fields }).flatMap(([id, value]) =>
    value === null ? [] : [[id, value] as const],
  );
  return { ...ticket, ...rest, fields: Object.fromEntries(set) };
}

export function BoardPage() {
  const { t } = useLingui();
  // From md up the rail holds the window controls and the way back to chats.
  const rail = useAppRail();
  const [params, setParams] = useSearchParams();
  const view = params.get("view") === "table" ? "table" : "kanban";
  const filter = params.get("tickets");
  const scope = filter === "open" || filter === "archived" ? filter : "board";
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const ticketsOptions = queries.tickets.list.queryOptions({
    input: scope === "board" ? {} : { scope },
  });
  const ticketsQuery = useQuery({ ...ticketsOptions, refetchOnWindowFocus: "always" });
  const botsQuery = useQuery(queries.bots.list.queryOptions());
  const tickets = ticketsQuery.data?.tickets ?? [];
  const fields = ticketsQuery.data?.fields ?? [];
  const laneIds = parseTicketLaneFieldIds(params.get("lanes"), fields);
  const laneFields = laneIds.flatMap((id) => fields.find((field) => field.id === id) ?? []);
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const bots = botsQuery.data ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const creating = selectedId === "new";
  // A change can take the open ticket out of the filtered list; its dialog keeps showing it.
  const [leftScope, setLeftScope] = useState<Ticket | null>(null);
  const change = useTicketChange(scope, setLeftScope);
  const pending = change.pending ? change.input : undefined;
  const shownTickets = pending
    ? tickets.map((ticket) => (ticket.id === pending.id ? withChange(ticket, pending) : ticket))
    : tickets;
  const selected =
    shownTickets.find((ticket) => ticket.id === selectedId) ??
    (leftScope?.id === selectedId ? leftScope : undefined);
  const loadFailed = ticketsQuery.error ?? botsQuery.error;
  const [liveUnavailable, setLiveUnavailable] = useState(false);
  const error = loadFailed
    ? errorText(loadFailed)
    : liveUnavailable
      ? t`Live task updates are unavailable.`
      : "";
  const showEmpty = !error && ticketsQuery.isSuccess && tickets.length === 0;
  useEffect(
    () =>
      followStream(
        (signal) => queries.notifications.subscribe.call(undefined, { signal }),
        (frame) => {
          if (frame.type !== "board") return;
          setLiveUnavailable(false);
          void spaceChanged("board", queryClient);
        },
        () => setLiveUnavailable(true),
      ),
    [queryClient, queries],
  );

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <header className="app-drag flex flex-wrap items-center gap-2 border-b px-3 py-3 sm:gap-3 sm:px-4">
        {desktopBridge() ? <WindowChrome besideRail={rail} /> : null}
        <div className="flex min-w-fit flex-1 items-center gap-1">
          <IconTooltip label={t`Back`}>
            <Link
              to="/app"
              aria-label={t`Back`}
              className={buttonVariants({
                variant: "ghost",
                size: "icon",
                className: `app-no-drag text-muted-foreground ${rail ? "md:hidden" : ""}`,
              })}
            >
              <ChevronLeft />
            </Link>
          </IconTooltip>
          <h1 className="font-medium">
            <Trans>Tasks</Trans>
          </h1>
        </div>
        <OptionSelect<TicketListScope>
          aria-label={t`Filter tasks`}
          className="app-no-drag w-auto max-w-full"
          value={scope}
          onValueChange={(value) => {
            const next = new URLSearchParams(params);
            if (value === "board") next.delete("tickets");
            else next.set("tickets", value);
            setSelectedId(null);
            setParams(next, { replace: true });
          }}
          options={[
            { value: "board", label: t`All tasks` },
            { value: "open", label: t`Open tasks` },
            { value: "archived", label: t`Archived` },
          ]}
        />
        {scope !== "archived" ? (
          <OptionSelect
            aria-label={t`Tasks view`}
            className="app-no-drag w-auto max-w-full"
            value={view}
            onValueChange={(value) => {
              const next = new URLSearchParams(params);
              if (value === "table") next.set("view", "table");
              else next.delete("view");
              setParams(next, { replace: true });
            }}
            options={[
              { value: "kanban", label: t`Kanban` },
              { value: "table", label: t`Table` },
            ]}
          />
        ) : null}
        {scope !== "archived" && view === "kanban" && fields.length ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button variant="secondary" className="app-no-drag max-w-full">
                  <span className="truncate">
                    {laneFields.length
                      ? t`Group by ${laneFields.map((field) => field.name).join(", ")}`
                      : t`Group by`}
                  </span>
                </Button>
              }
            />
            <DropdownMenuContent align="end">
              {fields.map((field) => (
                <DropdownMenuCheckboxItem
                  key={field.id}
                  checked={laneIds.includes(field.id)}
                  onCheckedChange={(checked) => {
                    const chosen = checked
                      ? [...laneIds, field.id]
                      : laneIds.filter((id) => id !== field.id);
                    const next = new URLSearchParams(params);
                    if (chosen.length) next.set("lanes", chosen.join(","));
                    else next.delete("lanes");
                    setParams(next, { replace: true });
                  }}
                >
                  {field.name}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <IconTooltip label={t`Fields`}>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t`Fields`}
            className="app-no-drag text-muted-foreground"
            onClick={() => setFieldsOpen(true)}
          >
            <SlidersHorizontal />
          </Button>
        </IconTooltip>
        {scope !== "archived" && !(showEmpty && scope === "board" && botsQuery.isSuccess) ? (
          <Button
            className="app-no-drag max-w-full whitespace-normal"
            onClick={() => setSelectedId("new")}
            disabled={bots.length === 0}
          >
            <Trans>New task</Trans>
          </Button>
        ) : null}
      </header>
      {error ? (
        <Notice tone="error" className="mx-4 mt-3">
          {error}
        </Notice>
      ) : null}
      <main className="relative min-h-0 min-w-0 flex-1 overflow-auto p-4">
        {view === "table" || scope === "archived" ? (
          <TicketTable
            tickets={shownTickets}
            bots={bots}
            fields={fields}
            onOpen={setSelectedId}
            changing={change.pending}
            onArchive={(id, archived) => change.run({ id, archived })}
          />
        ) : (
          <BoardColumns
            tickets={shownTickets}
            bots={bots}
            fields={fields}
            laneFields={laneFields}
            onOpen={setSelectedId}
            openOnly={scope === "open"}
            changing={change.pending}
            onArchive={(id, archived) => change.run({ id, archived })}
            onMove={(id, move) => change.run({ id, ...move })}
          />
        )}
        {!error && ticketsQuery.isPending ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <Spinner />
          </div>
        ) : showEmpty ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
            <Empty className="pointer-events-auto max-w-md flex-none bg-background/90 backdrop-blur-xs">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <SquareKanban aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>
                  {scope === "board" ? (
                    <Trans>No tasks yet</Trans>
                  ) : (
                    <Trans>No matching tasks</Trans>
                  )}
                </EmptyTitle>
              </EmptyHeader>
              <EmptyContent className="flex-row flex-wrap justify-center gap-2">
                {scope === "board" ? (
                  bots.length > 0 ? (
                    <>
                      <Button onClick={() => setSelectedId("new")}>
                        <Plus data-icon="inline-start" aria-hidden="true" />
                        <Trans>New task</Trans>
                      </Button>
                      <AskBotButton
                        bots={bots.filter((bot) => bot.conversationMode !== "private")}
                        prompt={t`Create a task on the Tasks board for `}
                      />
                    </>
                  ) : botsQuery.isSuccess ? (
                    <Link to="/app/new" className={buttonVariants()}>
                      <Trans>Create a bot</Trans>
                    </Link>
                  ) : null
                ) : (
                  <Button
                    variant="secondary"
                    onClick={() => {
                      const next = new URLSearchParams(params);
                      next.delete("tickets");
                      setSelectedId(null);
                      setParams(next, { replace: true });
                    }}
                  >
                    <Trans>Show all tasks</Trans>
                  </Button>
                )}
              </EmptyContent>
            </Empty>
          </div>
        ) : null}
      </main>
      {creating || selected ? (
        <TicketDialog
          key={selectedId}
          ticket={selected ?? null}
          changing={change.pending}
          onChange={change.run}
          bots={bots}
          fields={fields}
          onClose={() => setSelectedId(null)}
        />
      ) : null}
      {fieldsOpen ? (
        <BoardFieldsDialog fields={fields} tickets={tickets} onClose={() => setFieldsOpen(false)} />
      ) : null}
    </div>
  );
}

function useTicketChange(scope: TicketListScope, onLeftScope: (ticket: Ticket) => void) {
  const queries = useSpaceQueries();
  const client = useQueryClient();
  const list = queries.tickets.list.queryOptions({ input: scope === "board" ? {} : { scope } });
  return useSave({
    save: async (input: TicketChange, rpc) => {
      const before = client
        .getQueryData(list.queryKey)
        ?.tickets.find((ticket) => ticket.id === input.id);
      const saved = await rpc.tickets.update(input);
      if (saved && !ticketInScope(saved, scope)) onLeftScope(saved);
      // Publish the response only if the cached ticket still matches the one we edited.
      // A live read may have delivered a newer revision with the same timestamp.
      if (!before || !saved) return;
      client.setQueryData(list.queryKey, (current) => {
        if (!current?.tickets.includes(before)) return undefined;
        return {
          ...current,
          tickets: current.tickets.flatMap((ticket) =>
            ticket === before ? (ticketInScope(saved, scope) ? [saved] : []) : [ticket],
          ),
        };
      });
    },
    stale: [queries.tickets.list.key()],
    onFailed: (error) => toast.error(errorText(error)),
  });
}

type TextDraft = { base: string; value: string };

function editText(draft: TextDraft | null, saved: string, value: string): TextDraft | null {
  const base = draft?.base ?? saved;
  return value === base || value === saved ? null : { base, value };
}

function TicketDialog({
  ticket,
  changing,
  onChange,
  bots,
  fields,
  onClose,
}: {
  ticket: Ticket | null;
  changing: boolean;
  onChange: (input: TicketChange) => void;
  bots: Bot[];
  fields: TicketField[];
  onClose: () => void;
}) {
  const { t } = useLingui();
  const formId = useId();
  const statuses = useTicketStatusLabels();
  const priorities = useTicketPriorityLabels();
  const [titleDraft, setTitle] = useState<TextDraft | null>(null);
  const [descriptionDraft, setDescription] = useState<TextDraft | null>(null);
  const [newOwner, setOwner] = useState(bots[0]?.id ?? "");
  const [newPriority, setPriority] = useState<TicketPriority>("normal");
  const savedTitle = ticket?.title ?? "";
  const savedDescription = ticket?.description ?? "";
  const title = titleDraft?.value ?? savedTitle;
  const description = descriptionDraft?.value ?? savedDescription;
  const owner = ticket ? ticket.assigneeBotId : newOwner;
  const priority = ticket?.priority ?? newPriority;
  const titleChanged = title !== savedTitle;
  const descriptionChanged = description !== savedDescription;
  const textChanged = titleChanged || descriptionChanged;
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const commentsOptions = queries.tickets.comments.queryOptions({
    input: ticket ? { ticketId: ticket.id } : skipToken,
  });
  const commentsQuery = useQuery({ ...commentsOptions, refetchOnWindowFocus: "always" });
  const comments = commentsQuery.data ?? [];
  const [body, setBody] = useState("");
  const [fieldRaw, setFieldRaw] = useState<Record<string, string>>({});
  const unsavedInput =
    textChanged || body.trim() !== "" || Object.values(fieldRaw).some((raw) => raw !== "");
  const newValues = fields.map((field) => ({
    field,
    parsed: parseRawTicketFieldValue(field, fieldRaw[field.id] ?? ""),
  }));
  const newFieldValues = Object.fromEntries(
    newValues.flatMap(({ field, parsed }) =>
      "value" in parsed && parsed.value !== null ? [[field.id, parsed.value]] : [],
    ),
  );
  const newValuesValid = newValues.every(
    ({ field, parsed }) => "value" in parsed && (parsed.value !== null || !field.required),
  );
  const saving = useSave({
    save: async (_input, rpc) => {
      if (ticket)
        await rpc.tickets.update({
          id: ticket.id,
          ...(titleChanged ? { title } : {}),
          ...(descriptionChanged ? { description } : {}),
        });
      else
        await rpc.tickets.create({
          title,
          description,
          assigneeBotId: newOwner,
          priority: newPriority,
          ...(Object.keys(newFieldValues).length ? { fields: newFieldValues } : {}),
        });
    },
    stale: [queries.tickets.list.key()],
    closesScreen: true,
    onSaved: () => onClose(),
  });
  const commenting = useSave({
    save: async (text: string, rpc) => {
      if (!ticket) return;
      const row = await rpc.tickets.comment({ ticketId: ticket.id, body: text });
      // A list already on screen shows the comment at once, unless a read already brought it.
      if (queryClient.getQueryData(commentsOptions.queryKey)) {
        await writeSaved(queryClient, commentsOptions.queryKey, (previous = []) =>
          previous.some((item) => item.id === row.id) ? previous : [...previous, row],
        );
      } else {
        // A first read still in flight was sent before the post, so it is not waited for.
        await queryClient.cancelQueries({ queryKey: commentsOptions.queryKey, exact: true });
      }
      // Listed now, so the box empties before the list is read again, unless a newer
      // draft was typed while the post was in flight.
      setBody((current) => (current === text ? "" : current));
    },
    stale: [commentsOptions.queryKey],
  });
  const ownerBot = bots.find((bot) => bot.id === owner);
  const busy = changing || saving.pending || commenting.pending;
  const failure = saving.error ?? commenting.error;
  const shownError = failure
    ? errorText(failure)
    : commentsQuery.error
      ? errorText(commentsQuery.error)
      : "";

  function changeField(input: TicketChange) {
    if (busy) return false;
    saving.reset();
    commenting.reset();
    onChange(input);
    return true;
  }

  function commitFieldValue(field: TicketField, raw: string | null) {
    if (!ticket) return;
    if (raw === null) {
      setFieldRaw(({ [field.id]: _dropped, ...rest }) => rest);
      return;
    }
    const saved = ticket.fields[field.id] ?? null;
    const parsed = parseRawTicketFieldValue(field, raw);
    // A value that is not valid, or an empty one for a required field, goes back to what is saved.
    const next =
      "value" in parsed && (parsed.value !== null || !field.required) ? parsed.value : saved;
    if (next !== saved && !changeField({ id: ticket.id, fields: { [field.id]: next } })) return;
    setFieldRaw(({ [field.id]: _committed, ...rest }) => rest);
  }

  return (
    <Dialog
      open
      disablePointerDismissal={unsavedInput}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto rounded-2xl pointer-fine:max-h-[calc(100%-5rem)] sm:max-w-[min(42rem,calc(100%_-_2rem))] sm:px-8">
        <DialogHeader>
          <DialogTitle>{ticket?.title ?? t`New task`}</DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            // A field committed on blur as Save is clicked writes other columns, so it does not hold this back.
            if (
              saving.pending ||
              commenting.pending ||
              !title.trim() ||
              (ticket ? !textChanged : !owner || !newValuesValid)
            )
              return;
            commenting.reset();
            saving.run();
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={`${formId}-title`}>
                <Trans>Title</Trans>
              </FieldLabel>
              <Input
                id={`${formId}-title`}
                value={title}
                onChange={(event) => {
                  const value = event.target.value;
                  setTitle((draft) => editText(draft, savedTitle, value));
                }}
                maxLength={TICKET_TITLE_MAX_LENGTH}
                disabled={saving.pending}
                required
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${formId}-description`}>
                <Trans>Description</Trans>
              </FieldLabel>
              <Textarea
                id={`${formId}-description`}
                data-testid="ticket-description"
                value={description}
                onChange={(event) => {
                  const value = event.target.value;
                  setDescription((draft) => editText(draft, savedDescription, value));
                }}
                className="min-h-32"
                maxLength={TICKET_DESCRIPTION_MAX_LENGTH}
                disabled={saving.pending}
              />
            </Field>
            {ticket && textChanged ? (
              <div className="flex justify-end">
                <Button
                  type="submit"
                  disabled={saving.pending || commenting.pending || !title.trim()}
                >
                  <Trans>Save</Trans>
                </Button>
              </div>
            ) : null}
            <div className={`grid gap-5 ${ticket ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
              <Field>
                <FieldLabel htmlFor={`${formId}-owner`}>
                  <Trans>Owner</Trans>
                </FieldLabel>
                <div className="flex items-center gap-2">
                  <OptionSelect
                    id={`${formId}-owner`}
                    className="min-w-0 flex-1"
                    value={owner || null}
                    onValueChange={(value) => {
                      if (!ticket) setOwner(value);
                      else if (value !== ticket.assigneeBotId)
                        changeField({ id: ticket.id, assigneeBotId: value });
                    }}
                    disabled={busy}
                    required={!ticket}
                    options={bots.map((bot) => ({ value: bot.id, label: bot.name }))}
                  />
                  {ownerBot ? (
                    <IconTooltip label={t`Chat with ${ownerBot.name}`}>
                      <Link
                        to={`/app/${ownerBot.id}`}
                        aria-label={t`Chat with ${ownerBot.name}`}
                        className={buttonVariants({
                          variant: "ghost",
                          size: "icon",
                          className: "text-muted-foreground",
                        })}
                      >
                        <MessageCircle />
                      </Link>
                    </IconTooltip>
                  ) : null}
                </div>
              </Field>
              {ticket ? (
                <Field>
                  <FieldLabel htmlFor={`${formId}-status`}>
                    <Trans>Status</Trans>
                  </FieldLabel>
                  <OptionSelect<TicketStatus>
                    id={`${formId}-status`}
                    value={ticket.status}
                    onValueChange={(status) => {
                      if (status !== ticket.status) changeField({ id: ticket.id, status });
                    }}
                    disabled={busy}
                    options={TICKET_STATUSES.map((value) => ({ value, label: statuses[value] }))}
                  />
                </Field>
              ) : null}
              <Field>
                <FieldLabel htmlFor={`${formId}-priority`}>
                  <Trans>Priority</Trans>
                </FieldLabel>
                <OptionSelect<TicketPriority>
                  id={`${formId}-priority`}
                  value={priority}
                  onValueChange={(value) => {
                    if (!ticket) setPriority(value);
                    else if (value !== ticket.priority)
                      changeField({ id: ticket.id, priority: value });
                  }}
                  disabled={busy}
                  options={TICKET_PRIORITIES.map((value) => ({ value, label: priorities[value] }))}
                />
              </Field>
              {fields.map((field) => (
                <Field key={field.id}>
                  <FieldLabel htmlFor={`${formId}-field-${field.id}`}>{field.name}</FieldLabel>
                  <TicketFieldInput
                    id={`${formId}-field-${field.id}`}
                    field={field}
                    value={fieldRaw[field.id] ?? rawTicketFieldValue(ticket?.fields[field.id])}
                    onChange={(raw) => setFieldRaw((current) => ({ ...current, [field.id]: raw }))}
                    onCommit={ticket ? (raw) => commitFieldValue(field, raw) : undefined}
                    disabled={busy}
                  />
                </Field>
              ))}
            </div>
            {!ticket ? (
              <div className="flex justify-end">
                <Button type="submit" disabled={busy || !title.trim() || !owner || !newValuesValid}>
                  <Trans>Create</Trans>
                </Button>
              </div>
            ) : null}
          </FieldGroup>
        </form>
        {ticket ? (
          <div data-testid="ticket-comments" className="space-y-3 border-t pt-3">
            {comments.map((row) => (
              <div key={row.id} className="text-body">
                <div className="mb-1 flex items-center justify-between gap-3 text-label text-muted-foreground">
                  {row.authorBotId && bots.some((bot) => bot.id === row.authorBotId) ? (
                    <Link to={`/app/${row.authorBotId}`} className="hover:text-foreground">
                      {row.authorName}
                    </Link>
                  ) : (
                    <span>{row.authorName}</span>
                  )}
                  <time dateTime={row.createdAt}>{formatRelativeTime(row.createdAt)}</time>
                </div>
                <ChatMarkdown>{row.body}</ChatMarkdown>
              </div>
            ))}
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (busy || !body.trim()) return;
                saving.reset();
                commenting.run(body);
              }}
            >
              <Textarea
                aria-label={t`Comment`}
                value={body}
                onChange={(event) => setBody(event.target.value)}
                maxLength={TICKET_COMMENT_MAX_LENGTH}
              />
              <div className="flex justify-end">
                <Button type="submit" disabled={busy || !body.trim()}>
                  <Trans>Comment</Trans>
                </Button>
              </div>
            </form>
          </div>
        ) : null}
        {shownError ? (
          <p role="alert" className="text-body text-destructive">
            {shownError}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
