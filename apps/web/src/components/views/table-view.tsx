import { Trans, useLingui } from "@lingui/react/macro";
import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { collectionRecordTitle, formatFieldValue } from "@rakazo/core";
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@rakazo/ui-web";
import { Table2 } from "lucide-react";
import type { ReactNode } from "react";

export function CollectionTableView({
  fields,
  records,
  onSelectRecord,
  filtered = false,
  emptyAction,
}: {
  fields: readonly CollectionField[];
  records: readonly CollectionRecord[];
  onSelectRecord: (record: CollectionRecord) => void;
  filtered?: boolean;
  emptyAction?: ReactNode;
}) {
  const { t, i18n } = useLingui();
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
            {filtered ? <Trans>No matching records</Trans> : <Trans>No records yet</Trans>}
          </EmptyTitle>
        </EmptyHeader>
        {emptyAction ? (
          <EmptyContent className="flex-row flex-wrap justify-center gap-2">
            {emptyAction}
          </EmptyContent>
        ) : null}
      </Empty>
    );
  }

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <Table className="text-start">
        <TableHeader>
          <TableRow className="border-border text-label text-muted-foreground hover:bg-transparent">
            <TableHead className="px-4 py-2.5 text-start text-muted-foreground">
              {primaryField?.name ?? t`Title`}
            </TableHead>
            {secondaryFields.map((field) => (
              <TableHead key={field.id} className="px-4 py-2.5 text-start text-muted-foreground">
                {field.name}
              </TableHead>
            ))}
            {hasDatedRecords ? (
              <TableHead className="px-4 py-2.5 text-start text-muted-foreground">
                <Trans>Date</Trans>
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {records.map((record) => {
            const title = primaryField
              ? formatFieldValue(
                  primaryField,
                  record.values[primaryField.id],
                  t`Yes`,
                  t`No`,
                  i18n.locale,
                ) || t`Untitled`
              : collectionRecordTitle(visibleFields, record, t`Untitled`);
            return (
              <TableRow
                key={record.id}
                onClick={() => onSelectRecord(record)}
                className="cursor-pointer border-border hover:bg-accent/50"
              >
                <TableCell className="max-w-xs truncate px-4 py-2.5 font-medium text-foreground">
                  <button
                    type="button"
                    className="block max-w-full cursor-pointer truncate text-start focus-visible:outline-offset-[-2px]"
                  >
                    {title}
                  </button>
                </TableCell>
                {secondaryFields.map((field) => (
                  <TableCell
                    key={field.id}
                    className="max-w-xs truncate px-4 py-2.5 text-muted-foreground"
                  >
                    {formatFieldValue(field, record.values[field.id], t`Yes`, t`No`, i18n.locale)}
                  </TableCell>
                ))}
                {hasDatedRecords ? (
                  <TableCell className="px-4 py-2.5 text-body-sm tabular-nums text-muted-foreground">
                    {record.startsAt
                      ? i18n.date(record.startsAt, {
                          month: "short",
                          day: "numeric",
                        })
                      : ""}
                  </TableCell>
                ) : null}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
