import { createHash, randomUUID } from "node:crypto";
import type { MeetingCalendarAccount, PrivateSuggestion } from "@rakazo/contracts";
import type { BusyOccurrence } from "@rakazo/core";
import { ClientError, upcomingConflicts } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import type { EncryptedSecretStore } from "../secrets/secrets.js";

export function proactiveScope(spaceId: string, userId: string) {
  return `proactive:${JSON.stringify([spaceId, userId])}`;
}

export class SourceUnavailable extends ClientError {
  constructor() {
    super("NOT_FOUND", "This personal source is unavailable.");
  }
}

export type Owner = { spaceId: string; userId: string };
export type SourceRow = Prisma.ProactiveSourceGetPayload<object>;
export type Managed = { connectionId: string; revision: string; identity: string };
export type MailBinding = (
  | { kind: "inbox"; managed: Managed }
  | { kind: "bot"; address: string }
) & { name: string; consent: string; since: number };
export type Binding =
  | MailBinding
  | { kind: "agenda"; managed: Managed; name: string; calendarId: string }
  | { kind: "calendar"; name: string; account: MeetingCalendarAccount; calendarId: string };
export type Pending = PrivateSuggestion & {
  key: string;
  laterUntil?: number;
  thread?: string;
  version?: string;
};
export type Snapshot = {
  seen: string[];
  reviewedUntil?: Record<string, number>;
  items: Pending[];
  cursor?: string;
  more?: boolean;
  unconfirmed?: Pending[];
  awaitingBaseline?: boolean;
  pending?: string[];
  reviewAfter?: number;
  delivery?: number;
  hours?: { start: number; end: number } | null;
  notified?: string[];
};

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function conflicts(
  sourceId: string,
  previous: Snapshot | null,
  events: BusyOccurrence[],
  now: number,
): Snapshot {
  const seen: string[] = [];
  const items: Pending[] = [];
  for (const pair of upcomingConflicts(events, now)) {
    const key = fingerprint(pair.key);
    seen.push(key);
    if (!previous || previous.awaitingBaseline) continue;
    const existing = previous.items.find((i) => i.key === key);
    if (!existing && previous.seen.includes(key)) continue;
    items.push({
      ...existing,
      key,
      id: existing?.id ?? randomUUID(),
      sourceId,
      title: pair.first.title,
      details: pair.second.title,
      expiresAt: pair.start,
      overlapEnd: pair.end,
    });
  }
  return { ...previous, awaitingBaseline: undefined, seen, items };
}

export function visible(item: Pending, now: number) {
  return item.expiresAt > now && (!item.laterUntil || item.laterUntil <= now);
}

type Identity = Pick<SourceRow, "id" | "botId" | "spaceId" | "userId">;
function recordId(row: Identity, purpose: string) {
  return JSON.stringify(["proactive", row.spaceId, row.userId, row.botId, row.id, purpose]);
}

export class SourceSecrets {
  constructor(private readonly store: EncryptedSecretStore) {}
  async seal(row: Identity, value: Binding | Snapshot) {
    const id = recordId(row, "kind" in value ? "binding" : "state");
    return (
      await this.store.put(
        JSON.stringify(value),
        {
          spaceId: row.spaceId,
          userId: row.userId,
          operationId: row.id,
          traceId: row.id,
          signal: AbortSignal.timeout(10000),
        },
        { recordId: id },
      )
    ).ciphertext;
  }
  async binding(row: Identity & Pick<SourceRow, "sealedSource">): Promise<Binding> {
    return JSON.parse(await this.store.load(row.sealedSource, recordId(row, "binding")));
  }
  async snapshot(row: SourceRow): Promise<Snapshot | null> {
    return row.sealedState
      ? JSON.parse(await this.store.load(row.sealedState, recordId(row, "state")))
      : null;
  }
}
