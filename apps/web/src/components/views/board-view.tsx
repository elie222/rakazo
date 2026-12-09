import { Trans, useLingui } from "@lingui/react/macro";
import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@rakazo/ui-web";
import { SquareKanban } from "lucide-react";
import { collectionRecordTitle, formatFieldValue } from "./record-format";

export function CollectionBoardView({
  fields,
  records,
  groupByFieldId,
  onSelectRecord,
}: {
  fields: readonly CollectionField[];
  records: readonly CollectionRecord[];
  groupByFieldId?: string;
  onSelectRecord: (record: CollectionRecord) => void;
}) {
  const { t } = useLingui();
  const groupField =
    fields.find((f) => f.id === groupByFieldId && f.type === "select") ??
    fields.find((f) => f.type === "select");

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

  const options = groupField.options ?? [];
  const columns = [
    ...options.map((opt) => ({ id: opt.id, label: opt.label })),
    { id: "__none__", label: t`Unassigned` },
  ];
  const optionIds = new Set(options.map((o) => o.id));
  const summaryField = fields.find(
    (f) => !f.primary && f.id !== groupField.id && f.type !== "relation",
  );

  return (
    <div className="flex gap-4 overflow-x-auto pb-4">
      {columns.map((column) => {
        const items = records.filter((record) => {
          const val = record.values[groupField.id];
          const key = typeof val === "string" && optionIds.has(val) ? val : "__none__";
          return key === column.id;
        });
        if (column.id === "__none__" && items.length === 0) return null;
        return (
          <section
            key={column.id}
            className="flex w-72 shrink-0 flex-col rounded-xl border border-border bg-muted/40 p-3"
          >
            <div className="mb-2.5 flex items-center justify-between px-1">
              <span className="text-body-sm font-medium text-foreground">{column.label}</span>
              <span className="text-caption tabular-nums text-muted-foreground">
                {items.length}
              </span>
            </div>
            <div className="flex flex-col gap-2">
              {items.map((record) => {
                const title = collectionRecordTitle(fields, record);
                const meta = summaryField
                  ? formatFieldValue(summaryField, record.values[summaryField.id])
                  : "";
                return (
                  <button
                    key={record.id}
                    type="button"
                    onClick={() => onSelectRecord(record)}
                    className="rounded-lg border border-border bg-card p-3 text-start transition-colors hover:bg-accent/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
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
