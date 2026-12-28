import { Trans, useLingui } from "@lingui/react/macro";
import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { collectionRecordTitleSource, formatFieldValue } from "@rakazo/core";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@rakazo/ui-web";
import { List } from "lucide-react";
import type { ReactNode } from "react";

export function CollectionListView({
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
  const secondaryField = fields.find((f) => !f.primary && f.type !== "relation");

  if (records.length === 0) {
    return (
      <Empty className="py-12">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <List aria-hidden="true" />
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
    <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
      {records.map((record) => {
        const source = collectionRecordTitleSource(fields, record);
        const title = source?.title ?? t`Untitled`;
        const secondary =
          secondaryField && secondaryField.id !== source?.fieldId
            ? formatFieldValue(
                secondaryField,
                record.values[secondaryField.id],
                t`Yes`,
                t`No`,
                i18n.locale,
              )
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
                  {i18n.date(record.startsAt, {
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
