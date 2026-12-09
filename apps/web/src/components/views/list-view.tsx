import { Trans } from "@lingui/react/macro";
import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@rakazo/ui-web";
import { List } from "lucide-react";
import { collectionRecordTitle, formatFieldValue } from "./record-format";

export function CollectionListView({
  fields,
  records,
  onSelectRecord,
}: {
  fields: readonly CollectionField[];
  records: readonly CollectionRecord[];
  onSelectRecord: (record: CollectionRecord) => void;
}) {
  const secondaryField = fields.find((f) => !f.primary && f.type !== "relation");

  if (records.length === 0) {
    return (
      <Empty className="py-12">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <List aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle>
            <Trans>No records yet</Trans>
          </EmptyTitle>
          <EmptyDescription>
            <Trans>Add a record to start filling this collection.</Trans>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
      {records.map((record) => {
        const title = collectionRecordTitle(fields, record);
        const secondary = secondaryField
          ? formatFieldValue(secondaryField, record.values[secondaryField.id])
          : "";
        return (
          <button
            key={record.id}
            type="button"
            onClick={() => onSelectRecord(record)}
            className="flex w-full items-center justify-between gap-4 px-4 py-3 text-start transition-colors hover:bg-accent/50"
          >
            <span className="min-w-0 truncate text-body font-medium text-foreground">{title}</span>
            <span className="flex shrink-0 items-center gap-3 text-body-sm text-muted-foreground">
              {secondary ? <span className="max-w-48 truncate">{secondary}</span> : null}
              {record.startsAt ? (
                <span className="tabular-nums">
                  {new Date(record.startsAt).toLocaleDateString(undefined, {
                    month: "short",
                    day: "numeric",
                  })}
                </span>
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
