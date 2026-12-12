import {
  isPlainObject,
  sanitizeJsonValue,
  sanitizeUtf16ForJson,
  stripDirectionalControls,
} from "@rakazo/core";
import type { PrismaClient } from "../generated/prisma/client.js";

const WRITE_OPERATIONS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
]);
const WRITE_KEYS = ["data", "create", "update"] as const;

/**
 * Fields whose value names something a person reads: a bot, a space, a member, a workspace, a
 * page, or the sender label on a chat-app message (`name`, `displayName`, `participantNames`,
 * `fromLabel`, `title`, ...). A directional control in one makes the name draw as another name, so
 * it is dropped from them. Message text and every other value keep their characters:
 * mixed-direction writing uses the marks legitimately, and stored text must stay what was written.
 * Only identifier keys count: a JSON map keyed by file path (`references/title`) holds content.
 */
const NAME_KEY = /^\w*(names?|label|title)$/i;

/**
 * What a written string becomes in its column, by the name of the field it is written to. A raw
 * query or a lookup by that value uses it too, so it agrees with the row the write stored.
 */
export function storedText(value: string, field?: string): string {
  const repaired = sanitizeUtf16ForJson(value);
  return field !== undefined && NAME_KEY.test(field)
    ? stripDirectionalControls(repaired)
    : repaired;
}

/** Copy-on-change: untouched values keep their identity. Dates, bytes, and decimals pass through. */
function sanitizeValue(value: unknown, key?: string): unknown {
  if (typeof value === "string") return storedText(value, key);
  if (Array.isArray(value)) {
    const items = value.map((item) => sanitizeValue(item, key));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (!isPlainObject(value)) return value;
  const keys = Object.keys(value);
  // Only JSON can carry such a key (Prisma field names cannot); keep colliding keys apart,
  // then still sanitize entries so sibling name fields do not skip directional-control stripping.
  if (keys.some((entryKey) => sanitizeUtf16ForJson(entryKey) !== entryKey)) {
    const repaired = sanitizeJsonValue(value);
    return isPlainObject(repaired)
      ? sanitizeEntries(repaired, Object.keys(repaired), key)
      : repaired;
  }
  return sanitizeEntries(value, keys, key);
}

/** Prisma's `{ set }` and `{ push }` write the field they sit under, so they keep its name. */
const FIELD_OPERATIONS = new Set(["set", "push"]);

function sanitizeEntries(value: Record<string, unknown>, keys: readonly string[], field?: string) {
  let out: Record<string, unknown> | undefined;
  for (const key of keys) {
    if (!(key in value)) continue;
    const next = sanitizeValue(value[key], FIELD_OPERATIONS.has(key) && field ? field : key);
    if (next === value[key]) continue;
    out ??= { ...value };
    if (key === "__proto__") {
      Object.defineProperty(out, key, {
        value: next,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[key] = next;
    }
  }
  return out ?? value;
}

/**
 * Postgres rejects NUL in text columns, and NUL or an unpaired surrogate in json, so one such
 * character in pasted or tool-produced text would fail the whole write. Replace them in every
 * written value. Filters are left alone: they read rows and cannot store anything.
 */
export function sanitizeWriteArgs(operation: string, args: unknown): unknown {
  if (!WRITE_OPERATIONS.has(operation) || !isPlainObject(args)) return args;
  return sanitizeEntries(args, WRITE_KEYS);
}

export function withTextSanitization(prisma: PrismaClient): PrismaClient {
  return prisma.$extends({
    query: {
      $allModels: {
        $allOperations({ operation, args, query }) {
          return query(sanitizeWriteArgs(operation, args) as typeof args);
        },
      },
    },
  }) as unknown as PrismaClient;
}
