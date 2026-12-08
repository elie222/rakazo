import type { CalendarEntry } from "@rakazo/contracts";

export interface CalendarRangeQuery {
  spaceId: string;
  userId: string;
  spaceOnly?: boolean;
  from: Date;
  to: Date;
  includeCancelled?: boolean;
}

export interface CalendarSource {
  readonly id: string;
  listEntries(query: CalendarRangeQuery): Promise<CalendarEntry[]>;
}
