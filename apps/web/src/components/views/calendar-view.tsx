import { Trans, useLingui } from "@lingui/react/macro";
import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { entryDayKeys, localDateKey, monthGridDays, startOfDayLocal } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import { collectionRecordTitle } from "./record-format";

export function CollectionCalendarView({
  fields,
  records,
  onSelectRecord,
}: {
  fields: readonly CollectionField[];
  records: readonly CollectionRecord[];
  onSelectRecord: (record: CollectionRecord) => void;
}) {
  const { t, i18n } = useLingui();
  const [anchor, setAnchor] = useState(() => startOfDayLocal(new Date()));
  const todayKey = localDateKey(new Date());
  const days = monthGridDays(anchor);

  const byDay = new Map<string, CollectionRecord[]>();
  for (const record of records) {
    if (!record.startsAt) continue;
    for (const key of entryDayKeys(record.startsAt, record.endsAt, days)) {
      const bucket = byDay.get(key) ?? [];
      bucket.push(record);
      byDay.set(key, bucket);
    }
  }

  const monthLabel = anchor.toLocaleDateString(undefined, { month: "long", year: "numeric" });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <span className="text-body-lg font-medium">{monthLabel}</span>
        <div className="flex items-center gap-1">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setAnchor(startOfDayLocal(new Date()))}
          >
            <Trans>Today</Trans>
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t`Previous month`}
            onClick={() => setAnchor(new Date(anchor.getFullYear(), anchor.getMonth() - 1, 1))}
          >
            <ChevronLeft />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t`Next month`}
            onClick={() => setAnchor(new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1))}
          >
            <ChevronRight />
          </Button>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="grid grid-cols-7 border-b border-border bg-muted/40">
          {days.slice(0, 7).map((day) => (
            <div
              key={day.getDay()}
              className="px-2.5 py-2 text-label font-medium text-muted-foreground"
            >
              {i18n.date(day, { weekday: "short" })}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7 divide-x divide-y divide-border">
          {days.map((day) => {
            const key = localDateKey(day);
            const inMonth = day.getMonth() === anchor.getMonth();
            const isToday = key === todayKey;
            const dayRecords = byDay.get(key) ?? [];
            return (
              <div
                key={key}
                className={`min-h-24 p-2 ${inMonth ? "bg-card" : "bg-muted/20 text-muted-foreground"}`}
              >
                <div className="mb-1 flex items-center justify-end">
                  <span
                    className={`inline-flex size-6 items-center justify-center rounded-full text-caption tabular-nums ${
                      isToday
                        ? "bg-primary font-medium text-primary-foreground"
                        : "text-muted-foreground"
                    }`}
                  >
                    {day.getDate()}
                  </span>
                </div>
                <div className="flex flex-col gap-1">
                  {dayRecords.slice(0, 3).map((record) => (
                    <button
                      key={record.id}
                      type="button"
                      onClick={() => onSelectRecord(record)}
                      className="truncate rounded-md bg-muted px-1.5 py-0.5 text-start text-caption font-medium text-foreground transition-colors hover:bg-accent"
                    >
                      {collectionRecordTitle(fields, record, t`Untitled`)}
                    </button>
                  ))}
                  {dayRecords.length > 3 ? (
                    <span className="px-1 text-caption text-muted-foreground">
                      +{dayRecords.length - 3}
                    </span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
