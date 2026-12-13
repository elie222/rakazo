import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { localDayOfIso } from "@rakazo/core";

export function collectionRecordTitle(
  fields: readonly CollectionField[],
  record: Pick<CollectionRecord, "values">,
  untitled: string,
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
  return untitled;
}

export function formatFieldValue(
  field: CollectionField,
  value: unknown,
  yes: string,
  no: string,
): string {
  if (value === undefined || value === null || value === "") return "";
  if (field.type === "boolean") return value ? yes : no;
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
    const parsed = parseFieldDate(value);
    if (parsed) {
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

export function parseFieldDate(value: string): Date | null {
  const day = localDayOfIso(value);
  if (day) {
    const [year, month, date] = day.split("-").map(Number) as [number, number, number];
    const local = new Date(1970, 0, 1);
    // setFullYear keeps years 0-99 as given; the Date constructor maps them to 1900-1999.
    local.setFullYear(year, month - 1, date);
    return local;
  }
  // An ISO value localDayOfIso rejected is not a real date; other text is read as Date reads it.
  if (/^\d{4}-\d{2}-\d{2}/.test(value.trim())) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function startOfDayLocal(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function addDaysLocal(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

export function localDateKey(date: Date): string {
  const y = String(date.getFullYear()).padStart(4, "0");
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

/** The last day an entry covers. An end at midnight is exclusive: the entry ended the day before. */
export function entryLastDay(startsAt: string, endsAt: string | null): Date {
  const startDay = startOfDayLocal(new Date(startsAt));
  if (!endsAt) return startDay;
  const endDate = new Date(endsAt);
  const endDay = startOfDayLocal(endDate);
  const lastDay = endDate.getTime() === endDay.getTime() ? addDaysLocal(endDay, -1) : endDay;
  return lastDay.getTime() > startDay.getTime() ? lastDay : startDay;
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
  const lastDay = entryLastDay(startsAt, endsAt);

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
