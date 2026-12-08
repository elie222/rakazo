import type { CollectionField, CollectionRecord } from "@rakazo/contracts";

export function collectionRecordTitle(
  fields: readonly CollectionField[],
  record: Pick<CollectionRecord, "values">,
): string {
  const primary = fields.find((f) => f.primary);
  const candidates = [
    primary ? record.values[primary.id] : undefined,
    record.values.title,
    record.values.name,
    ...fields.filter((f) => f.type === "text").map((f) => record.values[f.id]),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return "Untitled";
}

export function formatFieldValue(field: CollectionField, value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (field.type === "boolean") return value ? "Yes" : "No";
  if (field.type === "select") {
    const str = String(value);
    return field.options?.find((opt) => opt.id === str)?.label ?? str;
  }
  if (field.type === "multi_select" && Array.isArray(value)) {
    return value
      .map((item) => {
        const str = String(item);
        return field.options?.find((opt) => opt.id === str)?.label ?? str;
      })
      .join(", ");
  }
  if (field.type === "date" && typeof value === "string") {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    const parsed = dateOnly
      ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
      : new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
    }
  }
  if (Array.isArray(value)) return value.map(String).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function startOfDayLocal(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function addDaysLocal(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

export function localDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function monthGridDays(anchor: Date): Date[] {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const offset = first.getDay();
  const start = addDaysLocal(first, -offset);
  return Array.from({ length: 42 }, (_, index) => addDaysLocal(start, index));
}

export function entryDayKeys(
  startsAt: string,
  endsAt: string | null,
  rangeDays: readonly Date[],
): string[] {
  if (rangeDays.length === 0) return [];
  const startDate = new Date(startsAt);
  if (Number.isNaN(startDate.getTime())) return [];
  const startDay = startOfDayLocal(startDate);
  let lastDay = startDay;

  if (endsAt) {
    const endDate = new Date(endsAt);
    if (!Number.isNaN(endDate.getTime()) && endDate.getTime() > startDay.getTime()) {
      const endMidnight =
        endDate.getHours() === 0 &&
        endDate.getMinutes() === 0 &&
        endDate.getSeconds() === 0 &&
        endDate.getMilliseconds() === 0;
      const candidate = endMidnight
        ? addDaysLocal(startOfDayLocal(endDate), -1)
        : startOfDayLocal(endDate);
      if (candidate.getTime() > lastDay.getTime()) lastDay = candidate;
    }
  }

  const rangeStart = startOfDayLocal(rangeDays[0]!);
  const rangeEnd = startOfDayLocal(rangeDays[rangeDays.length - 1]!);
  const from = startDay.getTime() < rangeStart.getTime() ? rangeStart : startDay;
  const to = lastDay.getTime() > rangeEnd.getTime() ? rangeEnd : lastDay;
  if (from.getTime() > to.getTime()) return [];

  const keys: string[] = [];
  for (let day = from; day.getTime() <= to.getTime(); day = addDaysLocal(day, 1)) {
    keys.push(localDateKey(day));
  }
  return keys;
}
