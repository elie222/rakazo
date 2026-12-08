import { Trans, useLingui } from "@lingui/react/macro";
import type {
  Bot,
  Ticket,
  TicketField,
  TicketFieldValue,
  TicketLane,
  TicketPriority,
  TicketStatus,
} from "@rakazo/contracts";
import {
  groupTicketsIntoLanes,
  isTicketCompletedStatus,
  laneFieldChanges,
  TICKET_STATUSES,
} from "@rakazo/contracts";
import { Badge, Button } from "@rakazo/ui-web";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@rakazo/ui-web/components/ui/dropdown-menu";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@rakazo/ui-web/components/ui/table";
import { ChevronDown, Ellipsis } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import { formatTicketFieldValue } from "./ticket-field-values";
import { useTicketPriorityLabels } from "./ticket-priority";
import { useTicketStatusLabels } from "./ticket-status";

const TICKET_DRAG_TYPE = "application/x-rakazo-ticket";

// Status, owner and priority keep their width; the ticket and each field share what is left.
const TABLE_FIXED_WIDTH = 416;
const TABLE_FLEXIBLE_WIDTH = 160;

const badgeColors = {
  success: { surface: "bg-success/10", dot: "bg-success" },
  warning: { surface: "bg-warning/10", dot: "bg-warning" },
  destructive: { surface: "bg-destructive/10", dot: "bg-destructive" },
};

const statusTones: Partial<Record<TicketStatus, keyof typeof badgeColors>> = {
  blocked: "warning",
  done: "success",
};

const priorityTones: Partial<Record<TicketPriority, keyof typeof badgeColors>> = {
  high: "warning",
  urgent: "destructive",
};

function TicketBadge({ tone, children }: { tone?: keyof typeof badgeColors; children: ReactNode }) {
  const colors = tone ? badgeColors[tone] : undefined;
  return (
    <Badge variant="secondary" className={colors ? `${colors.surface} text-foreground` : undefined}>
      {colors ? <span aria-hidden className={`size-1.5 rounded-full ${colors.dot}`} /> : null}
      {children}
    </Badge>
  );
}

type TicketViewProps = {
  tickets: Ticket[];
  bots: Bot[];
  fields: TicketField[];
  onOpen: (id: string) => void;
  changing: boolean;
  onArchive: (id: string, archived: boolean) => void;
};

function TicketActions({
  ticket,
  changing,
  onArchive,
}: Pick<TicketViewProps, "changing" | "onArchive"> & { ticket: Ticket }) {
  const { t } = useLingui();
  if (ticket.archivedAt === undefined) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label={t`Actions for ${ticket.ref}`}
            disabled={changing}
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => onArchive(ticket.id, !ticket.archivedAt)}>
          {ticket.archivedAt ? <Trans>Restore ticket</Trans> : <Trans>Archive ticket</Trans>}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type TicketMove = { status?: TicketStatus; fields?: Record<string, TicketFieldValue | null> };

const CARD_FIELDS_MAX = 3;

function fieldsOf(ticket: Ticket, fields: TicketField[]) {
  return fields.flatMap((field) => {
    const value = ticket.fields[field.id];
    return value === undefined ? [] : [{ field, text: formatTicketFieldValue(field, value) }];
  });
}

function TicketCard({
  ticket,
  bots,
  fields,
  changing,
  onOpen,
  onArchive,
  onDragStart,
  onDragEnd,
}: Pick<TicketViewProps, "bots" | "changing" | "onOpen" | "onArchive"> & {
  ticket: Ticket;
  fields: TicketField[];
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  const priorities = useTicketPriorityLabels();
  const values = fieldsOf(ticket, fields).slice(0, CARD_FIELDS_MAX);
  return (
    <div className="relative">
      <button
        type="button"
        data-testid={`board-card-${ticket.id}`}
        className="flex w-full flex-col items-start gap-1 rounded-lg border bg-background p-3 text-left text-body hover:bg-muted enabled:cursor-grab focus-visible:outline-2 focus-visible:outline-ring"
        draggable={!changing}
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData(TICKET_DRAG_TYPE, ticket.id);
          onDragStart();
        }}
        onDragEnd={onDragEnd}
        onClick={() => onOpen(ticket.id)}
      >
        <span className="flex w-full flex-wrap items-center justify-between gap-x-2 gap-y-1 pr-6">
          <span className="text-label text-muted-foreground">{ticket.ref}</span>
          {ticket.priority !== "normal" ? (
            <TicketBadge tone={priorityTones[ticket.priority]}>
              {priorities[ticket.priority]}
            </TicketBadge>
          ) : null}
        </span>
        <span className="w-full wrap-break-word font-medium">{ticket.title}</span>
        {ticket.assigneeBotId ? (
          <span className="text-label text-muted-foreground">
            {bots.find((bot) => bot.id === ticket.assigneeBotId)?.name}
          </span>
        ) : null}
        {values.length ? (
          <span className="flex w-full flex-wrap gap-x-2 text-label text-muted-foreground">
            {values.map(({ field, text }) => (
              <span key={field.id} className="wrap-break-word">
                {field.name}: {text}
              </span>
            ))}
          </span>
        ) : null}
      </button>
      <div className="absolute top-1 right-1">
        <TicketActions ticket={ticket} changing={changing} onArchive={onArchive} />
      </div>
    </div>
  );
}

export function BoardColumns({
  tickets,
  bots,
  fields,
  laneFields,
  onOpen,
  openOnly,
  changing,
  onArchive,
  onMove,
}: TicketViewProps & {
  laneFields: TicketField[];
  openOnly: boolean;
  onMove: (id: string, move: TicketMove) => void;
}) {
  const { t } = useLingui();
  const statuses = useTicketStatusLabels();
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [destination, setDestination] = useState<{ lane: string; status: TicketStatus } | null>(
    null,
  );
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const dragged = tickets.find((ticket) => ticket.id === draggedId);
  const lanes = laneFields.length ? groupTicketsIntoLanes(tickets, laneFields) : null;
  const laneIds = new Set(laneFields.map((field) => field.id));
  const cardFields = fields.filter((field) => !laneIds.has(field.id));

  function finishDrag() {
    setDraggedId(null);
    setDestination(null);
  }

  function dropMove(status: TicketStatus, lane: TicketLane | null): TicketMove | null {
    if (!dragged || changing) return null;
    const fieldChanges = lane ? laneFieldChanges(dragged, laneFields, lane.values) : {};
    if (!fieldChanges) return null;
    const move: TicketMove = {};
    if (status !== dragged.status) move.status = status;
    if (Object.keys(fieldChanges).length) move.fields = fieldChanges;
    return Object.keys(move).length ? move : null;
  }

  function laneLabel(lane: TicketLane) {
    return lane.values
      .map((value, index) => {
        const field = laneFields[index];
        if (!field) return "";
        return value === null ? t`No ${field.name}` : formatTicketFieldValue(field, value);
      })
      .join(" / ");
  }

  function columns(columnTickets: Ticket[], lane: TicketLane | null, laneIndex: number) {
    const laneKey = lane?.key ?? "";
    const Heading = lane ? "h3" : "h2";
    return TICKET_STATUSES.filter((status) => !openOnly || !isTicketCompletedStatus(status)).map(
      (status) => {
        const move = dropMove(status, lane);
        const headingId = `board-column-${lane ? `lane-${laneIndex}-` : ""}${status}`;
        const highlighted = move && destination?.lane === laneKey && destination.status === status;
        return (
          <section
            key={status}
            aria-labelledby={headingId}
            className={`min-w-40 flex-1 space-y-2 rounded-lg ${lane ? "min-h-16" : ""} ${highlighted ? "bg-muted ring-1 ring-border" : ""}`}
            onDragOver={(event) => {
              if (!move) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setDestination({ lane: laneKey, status });
            }}
            onDragLeave={(event) => {
              if (
                !(event.relatedTarget instanceof Node) ||
                !event.currentTarget.contains(event.relatedTarget)
              ) {
                setDestination((current) =>
                  current?.lane === laneKey && current.status === status ? null : current,
                );
              }
            }}
            onDrop={(event) => {
              if (!move || !dragged || event.dataTransfer.getData(TICKET_DRAG_TYPE) !== dragged.id)
                return;
              event.preventDefault();
              finishDrag();
              onMove(dragged.id, move);
            }}
          >
            <Heading id={headingId} className="flex px-1 py-1">
              <TicketBadge tone={statusTones[status]}>{statuses[status]}</TicketBadge>
            </Heading>
            {columnTickets
              .filter((ticket) => ticket.status === status)
              .map((ticket) => (
                <TicketCard
                  key={ticket.id}
                  ticket={ticket}
                  bots={bots}
                  fields={cardFields}
                  changing={changing}
                  onOpen={onOpen}
                  onArchive={onArchive}
                  onDragStart={() => setDraggedId(ticket.id)}
                  onDragEnd={finishDrag}
                />
              ))}
          </section>
        );
      },
    );
  }

  return (
    <div
      data-testid="board-columns"
      className={lanes ? "flex min-h-full flex-col gap-4" : "flex min-h-full gap-3"}
    >
      {lanes
        ? lanes.map((lane, index) => {
            const open = !collapsed.has(lane.key);
            const headingId = `board-lane-${index}`;
            return (
              <section key={lane.key} aria-labelledby={headingId}>
                <h2 id={headingId}>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-expanded={open}
                    onClick={() =>
                      setCollapsed((current) => {
                        const next = new Set(current);
                        if (!next.delete(lane.key)) next.add(lane.key);
                        return next;
                      })
                    }
                  >
                    <ChevronDown className={open ? "" : "-rotate-90 rtl:rotate-90"} />
                    {laneLabel(lane)}
                    <span className="font-normal text-muted-foreground">{lane.tickets.length}</span>
                  </Button>
                </h2>
                {open ? (
                  <div className="flex gap-3 pt-2">{columns(lane.tickets, lane, index)}</div>
                ) : null}
              </section>
            );
          })
        : columns(tickets, null, 0)}
    </div>
  );
}

export function TicketTable({
  tickets,
  bots,
  fields,
  onOpen,
  changing,
  onArchive,
}: TicketViewProps) {
  const statuses = useTicketStatusLabels();
  const priorities = useTicketPriorityLabels();

  return (
    <div className="overflow-hidden rounded-lg border">
      <Table
        className="table-fixed"
        style={{ minWidth: `${TABLE_FIXED_WIDTH + (fields.length + 1) * TABLE_FLEXIBLE_WIDTH}px` }}
      >
        <colgroup>
          <col />
          <col className="w-32" />
          <col className="w-36" />
          {fields.map((field) => (
            <col key={field.id} />
          ))}
          <col className="w-36" />
        </colgroup>
        <TableHeader className="bg-muted/60">
          <TableRow className="hover:bg-transparent">
            <TableHead scope="col" className="px-4 text-label text-muted-foreground">
              <Trans>Ticket</Trans>
            </TableHead>
            <TableHead scope="col" className="px-4 text-label text-muted-foreground">
              <Trans>Status</Trans>
            </TableHead>
            <TableHead scope="col" className="px-4 text-label text-muted-foreground">
              <Trans>Owner</Trans>
            </TableHead>
            {fields.map((field) => (
              <TableHead
                key={field.id}
                scope="col"
                className="truncate px-4 text-label text-muted-foreground"
              >
                {field.name}
              </TableHead>
            ))}
            <TableHead scope="col" className="px-4 text-label text-muted-foreground">
              <Trans>Priority</Trans>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {tickets.map((ticket) => (
            <TableRow key={ticket.id} className="focus-within:bg-muted/50">
              <TableCell className="px-4 py-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start px-0 hover:bg-transparent"
                  onClick={() => onOpen(ticket.id)}
                >
                  <span className="shrink-0 text-label font-normal text-muted-foreground">
                    {ticket.ref}
                  </span>
                  <span className="truncate">{ticket.title}</span>
                </Button>
              </TableCell>
              <TableCell className="px-4 py-1.5">
                <TicketBadge tone={statusTones[ticket.status]}>
                  {statuses[ticket.status]}
                </TicketBadge>
              </TableCell>
              <TableCell className="truncate px-4 py-1.5 text-muted-foreground">
                {bots.find((bot) => bot.id === ticket.assigneeBotId)?.name ?? "—"}
              </TableCell>
              {fields.map((field) => {
                const value = ticket.fields[field.id];
                return (
                  <TableCell key={field.id} className="truncate px-4 py-1.5 text-muted-foreground">
                    {value === undefined ? "" : formatTicketFieldValue(field, value)}
                  </TableCell>
                );
              })}
              <TableCell className="px-4 py-1.5">
                <div className="flex items-center justify-between gap-1">
                  <TicketBadge tone={priorityTones[ticket.priority]}>
                    {priorities[ticket.priority]}
                  </TicketBadge>
                  <TicketActions ticket={ticket} changing={changing} onArchive={onArchive} />
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
