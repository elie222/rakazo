import type { CollectionField } from "@rakazo/contracts";

type RecordDraft = {
  values: Record<string, unknown>;
  dirty: ReadonlySet<string>;
};

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Initializes a record draft from an existing record (keeping numbers as editable text). */
export function createRecordDraft(
  fields: readonly CollectionField[],
  initial?: Record<string, unknown> | null,
): RecordDraft {
  const values: Record<string, unknown> = {};
  if (initial) {
    for (const field of fields) {
      if (field.type === "relation") continue;
      const raw = initial[field.id];
      if (raw === undefined) continue;
      if (field.type === "number" && raw !== null) {
        values[field.id] = String(raw);
      } else if (field.type === "date" && typeof raw === "string") {
        values[field.id] = raw.slice(0, 10);
      } else {
        values[field.id] = raw;
      }
    }
  }
  return { values, dirty: new Set<string>() };
}

/** Updates one field in the draft and marks it dirty for partial submission on edit. */
export function updateRecordDraft(
  draft: RecordDraft,
  fieldId: string,
  value: unknown,
): RecordDraft {
  const dirty = new Set(draft.dirty);
  dirty.add(fieldId);
  return {
    values: { ...draft.values, [fieldId]: value },
    dirty,
  };
}

/** Toggles one option ID in a multi-select field without altering other selected IDs. */
export function toggleMultiSelectOption(current: unknown, optionId: string): string[] {
  const list = Array.isArray(current) ? current.map(String) : [];
  return list.includes(optionId) ? list.filter((id) => id !== optionId) : [...list, optionId];
}

function isEmptyFieldValue(field: CollectionField, raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (field.type === "boolean") return false;
  if (Array.isArray(raw)) return raw.length === 0;
  return String(raw).trim() === "";
}

function parseNumberDraft(raw: unknown): { ok: true; value: number | "" } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, value: "" };
  const text = String(raw).trim();
  if (text === "") return { ok: true, value: "" };
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return { ok: false };
  return { ok: true, value: parsed };
}

/** Checks required fields and number/date syntax before allowing submission. */
export function isRecordDraftValid(
  fields: readonly CollectionField[],
  draft: RecordDraft,
): boolean {
  for (const field of fields) {
    if (field.type === "relation") continue;
    const raw = draft.values[field.id];
    if (field.required && isEmptyFieldValue(field, raw)) return false;
    if (field.type === "number" && !parseNumberDraft(raw).ok) return false;
    if (field.type === "date" && raw !== undefined && raw !== null && String(raw).trim() !== "") {
      if (!ISO_DAY.test(String(raw).trim())) return false;
    }
  }
  return true;
}

/**
 * Builds the `values` payload for `collections/records/save`.
 * On edit, includes only dirty fields so concurrent updates to untouched fields are preserved.
 */
export function buildRecordSubmitValues(
  fields: readonly CollectionField[],
  draft: RecordDraft,
  isEdit: boolean,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.type === "relation") continue;
    if (isEdit && !draft.dirty.has(field.id)) continue;
    if (!isEdit && !(field.id in draft.values)) continue;
    const raw = draft.values[field.id];
    if (field.type === "number") {
      const parsed = parseNumberDraft(raw);
      if (parsed.ok) payload[field.id] = parsed.value;
    } else if (field.type === "date") {
      payload[field.id] = typeof raw === "string" ? raw.trim() : "";
    } else {
      payload[field.id] = raw;
    }
  }
  return payload;
}
