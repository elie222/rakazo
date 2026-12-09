import { Trans, useLingui } from "@lingui/react/macro";
import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@rakazo/ui-web";
import { Table2 } from "lucide-react";
import { collectionRecordTitle, formatFieldValue } from "./record-format";

export function CollectionTableView({
  fields,
  records,
  onSelectRecord,
}: {
  fields: readonly CollectionField[];
  records: readonly CollectionRecord[];
  onSelectRecord: (record: CollectionRecord) => void;
}) {
  const { t } = useLingui();
  const visibleFields = fields.filter((field) => field.type !== "relation");
  const primaryField = visibleFields.find((f) => f.primary) ?? visibleFields[0];
  const secondaryFields = visibleFields.filter((f) => f.id !== primaryField?.id).slice(0, 6);
  const hasDatedRecords = records.some((r) => Boolean(r.startsAt));

  if (records.length === 0) {
    return (
      <Empty className="py-12">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Table2 aria-hidden="true" />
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
    <div className="overflow-x-auto rounded-xl border border-border bg-card">
      <table className="w-full border-collapse text-start text-body">
        <thead>
          <tr className="border-b border-border text-label text-muted-foreground">
            <th className="px-4 py-2.5 text-start font-medium">{primaryField?.name ?? t`Title`}</th>
            {secondaryFields.map((field) => (
              <th key={field.id} className="px-4 py-2.5 text-start font-medium">
                {field.name}
              </th>
            ))}
            {hasDatedRecords ? (
              <th className="px-4 py-2.5 text-start font-medium">
                <Trans>Date</Trans>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {records.map((record) => {
            const title = collectionRecordTitle(fields, record);
            return (
              <tr
                key={record.id}
                onClick={() => onSelectRecord(record)}
                className="cursor-pointer transition-colors hover:bg-accent/50"
              >
                <td className="max-w-xs truncate px-4 py-2.5 font-medium text-foreground">
                  {title}
                </td>
                {secondaryFields.map((field) => (
                  <td
                    key={field.id}
                    className="max-w-xs truncate px-4 py-2.5 text-muted-foreground"
                  >
                    {formatFieldValue(field, record.values[field.id])}
                  </td>
                ))}
                {hasDatedRecords ? (
                  <td className="whitespace-nowrap px-4 py-2.5 text-body-sm tabular-nums text-muted-foreground">
                    {record.startsAt
                      ? new Date(record.startsAt).toLocaleDateString(undefined, {
                          month: "short",
                          day: "numeric",
                        })
                      : ""}
                  </td>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
