import type { MobileGroup, MobileSnapshot } from "../api/mobile-types";

function equalValue(previous: unknown, next: unknown): boolean {
  if (Object.is(previous, next)) return true;
  if (!previous || !next || typeof previous !== "object" || typeof next !== "object") {
    return false;
  }
  if (Array.isArray(previous) || Array.isArray(next)) {
    return (
      Array.isArray(previous) &&
      Array.isArray(next) &&
      previous.length === next.length &&
      previous.every((value, index) => equalValue(value, next[index]))
    );
  }
  const previousRecord = previous as Record<string, unknown>;
  const nextRecord = next as Record<string, unknown>;
  const keys = Object.keys(previousRecord);
  return (
    keys.length === Object.keys(nextRecord).length &&
    keys.every(
      (key) => Object.hasOwn(nextRecord, key) && equalValue(previousRecord[key], nextRecord[key]),
    )
  );
}

/**
 * Compare projected screen snapshots; the replay cursor stays current in snapRef. A changed
 * snapshot keeps each unchanged message's object, and every other unchanged field (a group's
 * members reach every row), so a row whose inputs did not change is not drawn again.
 */
export function reconcileVisibleThreadSnapshot(
  previous: MobileSnapshot | null,
  next: MobileSnapshot | null,
): MobileSnapshot | null {
  if (previous === next || !previous || !next) return next;
  const shown = new Map(previous.messages.map((message) => [message.id, message]));
  let kept = 0;
  const messages = next.messages.map((message) => {
    const before = shown.get(message.id);
    if (!before || (!Object.is(before, message) && !equalValue(before, message))) return message;
    kept += 1;
    return before;
  });
  const messagesUnchanged =
    kept === previous.messages.length &&
    next.messages.length === previous.messages.length &&
    messages.every((message, index) => message === previous.messages[index]);

  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const retainedFields: [string, unknown][] = [];
  let fieldsUnchanged = true;

  for (const [key, value] of Object.entries(after)) {
    if (key === "messages" || key === "cursor") continue;
    if (!Object.hasOwn(before, key)) {
      fieldsUnchanged = false;
      continue;
    }
    const prevValue = before[key];
    if (Object.is(prevValue, value)) continue;
    if (equalValue(prevValue, value)) {
      retainedFields.push([key, prevValue]);
    } else {
      fieldsUnchanged = false;
    }
  }
  if (fieldsUnchanged) {
    for (const key of Object.keys(before)) {
      if (key === "messages" || key === "cursor") continue;
      if (!Object.hasOwn(after, key)) {
        fieldsUnchanged = false;
        break;
      }
    }
  }

  if (messagesUnchanged && fieldsUnchanged) return previous;
  if (kept === 0 && retainedFields.length === 0) return next;
  return {
    ...next,
    ...Object.fromEntries(retainedFields),
    messages: messagesUnchanged ? previous.messages : kept === 0 ? next.messages : messages,
  };
}

/** A group chat's members in its order, once the chat or its group list has loaded them. */
export function threadGroupMembers(
  groupId: string | undefined,
  snap: Pick<MobileSnapshot, "members"> | null,
  groups: readonly Pick<MobileGroup, "id" | "members">[],
) {
  return groupId
    ? (snap?.members ?? groups.find((group) => group.id === groupId)?.members)
    : undefined;
}
