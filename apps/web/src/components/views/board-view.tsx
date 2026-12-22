import { Trans, useLingui } from "@lingui/react/macro";
import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { collectionRecordTitle, formatFieldValue } from "@rakazo/core";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  useColumnDrag,
} from "@rakazo/ui-web";
import { SquareKanban } from "lucide-react";
import { useId } from "react";

const RECORD_DRAG_TYPE = "application/x-rakazo-collection-record";
const UNASSIGNED_COLUMN = "__none__";

type BoardProps = {
  fields: readonly CollectionField[];
  records: readonly CollectionRecord[];
  groupByFieldId?: string;
  changing?: boolean;
  onSelectRecord: (record: CollectionRecord) => void;
  onMoveRecord?: (recordId: string, fieldId: string, value: string | null) => void;
};

export function CollectionBoardView(props: BoardProps) {
  const { fields, groupByFieldId } = props;
  const groupField =
    fields.find((f) => f.id === groupByFieldId && f.type === "select") ??
    fields.find((f) => f.type === "select");
  return <BoardColumns key={groupField?.id} {...props} groupField={groupField} />;
}

function BoardColumns({
  fields,
  records,
  groupField,
  changing = false,
  onSelectRecord,
  onMoveRecord,
}: BoardProps & { groupField: CollectionField | undefined }) {
  const { t } = useLingui();
  const boardId = useId();
  const options = groupField?.options ?? [];
  const optionIds = new Set(options.map((o) => o.id));
  const columnKeyOf = (record: CollectionRecord) => {
    if (!groupField) return UNASSIGNED_COLUMN;
    const val = record.values[groupField.id];
    return typeof val === "string" && optionIds.has(val) ? val : UNASSIGNED_COLUMN;
  };
  const drag = useColumnDrag<string, string>({
    dragType: RECORD_DRAG_TYPE,
    disabled: changing || !groupField,
    getItemColumn: (id) => {
      const record = records.find((r) => r.id === id);
      return record ? columnKeyOf(record) : undefined;
    },
    onMove:
      groupField && onMoveRecord
        ? (recordId, columnId) =>
            onMoveRecord(recordId, groupField.id, columnId === UNASSIGNED_COLUMN ? null : columnId)
        : undefined,
  });

  if (!groupField) {
    return (
      <Empty className="py-12">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <SquareKanban aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle>
            <Trans>No select field for board view</Trans>
          </EmptyTitle>
          <EmptyDescription>
            <Trans>Add a select field to group records into columns.</Trans>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const columns = [
    ...options.map((opt) => ({ id: opt.id, label: opt.label })),
    { id: UNASSIGNED_COLUMN, label: t`Unassigned` },
  ];
  const summaryField = fields.find(
    (f) => !f.primary && f.id !== groupField.id && f.type !== "relation",
  );
  const canDrag = Boolean(onMoveRecord) && !changing;

  return (
    <div className="flex gap-4 overflow-x-auto pb-4">
      {columns.map((column) => {
        const items = records.filter((record) => columnKeyOf(record) === column.id);
        if (column.id === UNASSIGNED_COLUMN && items.length === 0) return null;
        const headingId = `${boardId}-column-${column.id}`;
        return (
          <section
            key={column.id}
            aria-labelledby={headingId}
            className={`flex w-72 shrink-0 flex-col rounded-xl border p-3 transition-colors ${
              drag.isDropTarget(column.id)
                ? "border-ring bg-muted ring-1 ring-border"
                : "border-border bg-muted/40"
            }`}
            {...drag.columnProps(column.id)}
          >
            <div className="mb-2.5 flex items-center justify-between px-1">
              <span id={headingId} className="text-body-sm font-medium text-foreground">
                {column.label}
              </span>
              <span className="text-caption tabular-nums text-muted-foreground">
                {items.length}
              </span>
            </div>
            <div className="flex flex-col gap-2">
              {items.map((record) => {
                const title = collectionRecordTitle(fields, record, t`Untitled`);
                const meta = summaryField
                  ? formatFieldValue(summaryField, record.values[summaryField.id], t`Yes`, t`No`)
                  : "";
                return (
                  <button
                    key={record.id}
                    type="button"
                    data-testid={`collection-board-card-${record.id}`}
                    onClick={() => onSelectRecord(record)}
                    className={`rounded-lg border border-border bg-card p-3 text-start transition-colors hover:bg-accent/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring ${
                      canDrag ? "cursor-grab" : ""
                    }`}
                    {...drag.cardProps(record.id)}
                  >
                    <div className="truncate text-body font-medium text-foreground">{title}</div>
                    {meta ? (
                      <div className="mt-1 truncate text-body-sm text-muted-foreground">{meta}</div>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
