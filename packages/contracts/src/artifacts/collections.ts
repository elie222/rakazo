import * as z from "zod";
import { Id, IsoDate } from "../ids.js";
import { PageIconColorSchema } from "./pages.js";
import { COLLECTION_NAME_MAX_LENGTH } from "./sidebar-pins.js";

export const CALENDAR_COLLECTION_KIND = "calendar";

const CollectionFieldTypeSchema = z.enum([
  "text",
  "number",
  "select",
  "multi_select",
  "boolean",
  "date",
  "url",
  "email",
  "phone",
  "relation",
]);

/** The most fields a list can have, and the most choices a choice field can have. */
export const COLLECTION_FIELDS_MAX = 60;
export const COLLECTION_FIELD_OPTIONS_MAX = 50;

const CollectionFieldOptionSchema = z.object({
  id: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(80),
  color: z.string().trim().max(40).optional(),
});

export const CollectionFieldSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(80),
  type: CollectionFieldTypeSchema,
  required: z.boolean().optional(),
  primary: z.boolean().optional(),
  options: z.array(CollectionFieldOptionSchema).max(COLLECTION_FIELD_OPTIONS_MAX).optional(),
  targetCollectionId: Id.optional(),
});
export type CollectionField = z.infer<typeof CollectionFieldSchema>;

const CollectionViewTypeSchema = z.enum(["table", "board", "calendar", "list"]);
export type CollectionViewType = z.infer<typeof CollectionViewTypeSchema>;

export const CollectionViewSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(80),
  type: CollectionViewTypeSchema,
  groupByFieldId: z.string().trim().max(80).optional(),
  sortByFieldId: z.string().trim().max(80).optional(),
  sortDirection: z.enum(["asc", "desc"]).optional(),
  visibleFieldIds: z.array(z.string().trim().max(80)).max(60).optional(),
});
export type CollectionView = z.infer<typeof CollectionViewSchema>;

export const CollectionRecordKeyKindSchema = z.enum([
  "email",
  "phone",
  "domain",
  "handle",
  "source",
]);
export type CollectionRecordKeyKind = z.infer<typeof CollectionRecordKeyKindSchema>;

export const CollectionRecordKeyInputSchema = z.object({
  kind: CollectionRecordKeyKindSchema,
  value: z.string().trim().min(1).max(255),
});
export type CollectionRecordKeyInput = z.infer<typeof CollectionRecordKeyInputSchema>;

export const CollectionSchema = z.object({
  id: Id,
  spaceId: Id,
  name: z.string().max(COLLECTION_NAME_MAX_LENGTH),
  icon: z.string().nullable(),
  iconColor: PageIconColorSchema.nullable(),
  createdByBotId: Id.nullable(),
  createdByUserId: Id.nullable(),
  memberUserId: Id.nullable(),
  kind: z.string().nullable(),
  fields: z.array(CollectionFieldSchema),
  views: z.array(CollectionViewSchema),
  archivedAt: IsoDate.nullable(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
  recordCount: z.number().int().nonnegative().optional(),
  pinned: z.boolean().optional(),
});
export type Collection = z.infer<typeof CollectionSchema>;

export const CollectionRecordValuesSchema = z.record(z.string(), z.unknown());

export const CollectionRecordRelationLinkSchema = z.object({
  fieldId: z.string(),
  direction: z.enum(["outgoing", "incoming"]),
  recordId: Id,
  collectionId: Id,
  collectionName: z.string(),
  title: z.string(),
});
export type CollectionRecordRelationLink = z.infer<typeof CollectionRecordRelationLinkSchema>;

export const CollectionRecordActivitySchema = z.object({
  id: Id,
  recordId: Id,
  kind: z.string(),
  sourceId: z.string(),
  occurredAt: IsoDate,
  createdAt: IsoDate,
});
export type CollectionRecordActivity = z.infer<typeof CollectionRecordActivitySchema>;

export const CollectionRecordSchema = z.object({
  id: Id,
  collectionId: Id,
  spaceId: Id,
  values: CollectionRecordValuesSchema,
  startsAt: IsoDate.nullable(),
  endsAt: IsoDate.nullable(),
  allDay: z.boolean(),
  keys: z.array(CollectionRecordKeyInputSchema),
  relations: z.array(CollectionRecordRelationLinkSchema).optional(),
  createdByBotId: Id.nullable(),
  createdByUserId: Id.nullable(),
  archivedAt: IsoDate.nullable(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type CollectionRecord = z.infer<typeof CollectionRecordSchema>;

export const CreateCollectionInput = z.object({
  name: z.string().trim().min(1).max(COLLECTION_NAME_MAX_LENGTH),
  icon: z.string().trim().max(40).nullable().optional(),
  iconColor: PageIconColorSchema.nullable().optional(),
  kind: z.string().trim().min(1).max(60).nullable().optional(),
  memberOnly: z.boolean().optional(),
  fields: z.array(CollectionFieldSchema).min(1).max(COLLECTION_FIELDS_MAX),
  views: z.array(CollectionViewSchema).max(20).optional(),
});
export type CreateCollectionInput = z.infer<typeof CreateCollectionInput>;

export const UpdateCollectionInput = z.object({
  collectionId: Id,
  name: z.string().trim().min(1).max(COLLECTION_NAME_MAX_LENGTH).optional(),
  icon: z.string().trim().max(40).nullable().optional(),
  iconColor: PageIconColorSchema.nullable().optional(),
  fields: z.array(CollectionFieldSchema).min(1).max(COLLECTION_FIELDS_MAX).optional(),
  views: z.array(CollectionViewSchema).max(20).optional(),
});
export type UpdateCollectionInput = z.infer<typeof UpdateCollectionInput>;

export const ListCollectionRecordsInput = z.object({
  collectionId: Id,
  query: z.string().trim().max(200).optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type ListCollectionRecordsInput = z.infer<typeof ListCollectionRecordsInput>;

export const SaveCollectionRecordInput = z.object({
  collectionId: Id,
  recordId: Id.optional(),
  values: CollectionRecordValuesSchema,
  startsAt: IsoDate.nullable().optional(),
  endsAt: IsoDate.nullable().optional(),
  allDay: z.boolean().optional(),
  keys: z.array(CollectionRecordKeyInputSchema).max(50).optional(),
  relations: z.record(z.string(), z.array(Id).max(100)).optional(),
  unarchive: z.boolean().optional(),
});
export type SaveCollectionRecordInput = z.infer<typeof SaveCollectionRecordInput>;

export const ArchiveCollectionRecordInput = z.object({
  collectionId: Id,
  recordId: Id,
  archived: z.boolean().default(true),
});
export type ArchiveCollectionRecordInput = z.infer<typeof ArchiveCollectionRecordInput>;

/** Default fields for a new CRM list created from web or mobile. */
export function defaultCollectionFields(
  labels: {
    title: string;
    status: string;
    open: string;
    inProgress: string;
    done: string;
    notes: string;
  },
  withStatus: boolean,
): CollectionField[] {
  return [
    { id: "title", name: labels.title, type: "text", primary: true, required: true },
    ...(withStatus
      ? [
          {
            id: "status",
            name: labels.status,
            type: "select" as const,
            options: [
              { id: "open", label: labels.open },
              { id: "in_progress", label: labels.inProgress },
              { id: "done", label: labels.done },
            ],
          },
        ]
      : []),
    { id: "notes", name: labels.notes, type: "text" },
  ];
}

export type CollectionFieldType = z.infer<typeof CollectionFieldTypeSchema>;
type CollectionFieldOption = NonNullable<CollectionField["options"]>[number];

/** Types a person can add from the field editor; a relation also needs a target list. */
export const EDITABLE_COLLECTION_FIELD_TYPES = [
  "text",
  "number",
  "select",
  "multi_select",
  "boolean",
  "date",
  "url",
  "email",
  "phone",
] as const satisfies readonly CollectionFieldType[];

const ID_MAX = 80;
const SUFFIX_LENGTH = 4;

function slugId(label: string, fallback: string): string {
  const slug = label
    .slice(0, ID_MAX * 4)
    .normalize("NFKD")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join("_")
    .slice(0, ID_MAX - SUFFIX_LENGTH - 8);
  return (slug.endsWith("_") ? slug.slice(0, -1) : slug) || fallback;
}

function randomSuffix(): string {
  let suffix = "";
  while (suffix.length < SUFFIX_LENGTH) suffix += Math.random().toString(36).slice(2);
  return suffix.slice(0, SUFFIX_LENGTH);
}

/**
 * An id for a new field or choice: its name plus a random suffix. Records keep the values of
 * removed fields and choices, and the list no longer knows those ids, so a new one must not
 * reuse them. The suffix also keeps an id from matching a built-in object property.
 */
export function newCollectionId(
  label: string,
  takenIds: Iterable<string>,
  fallback: string,
  suffix: () => string = randomSuffix,
): string {
  const taken = new Set(takenIds);
  const base = slugId(label, fallback);
  for (;;) {
    const id = `${base}_${suffix()}`;
    if (!taken.has(id)) return id;
  }
}

/** Views without references to fields that are gone, so a board or sort never points at nothing. */
export function collectionViewsForFields(
  views: readonly CollectionView[],
  fields: readonly CollectionField[],
): CollectionView[] {
  const ids = new Set(fields.map((field) => field.id));
  return views.map((view) => {
    const { groupByFieldId, sortByFieldId, sortDirection, visibleFieldIds, ...rest } = view;
    return {
      ...rest,
      ...(groupByFieldId && ids.has(groupByFieldId) ? { groupByFieldId } : {}),
      ...(sortByFieldId && ids.has(sortByFieldId)
        ? { sortByFieldId, ...(sortDirection ? { sortDirection } : {}) }
        : {}),
      ...(visibleFieldIds ? { visibleFieldIds: visibleFieldIds.filter((id) => ids.has(id)) } : {}),
    };
  });
}

type CollectionFieldsProblem =
  | "empty"
  | "tooMany"
  | "unnamed"
  | "duplicateName"
  | "unnamedChoice"
  | "duplicateChoice"
  | "tooManyChoices";

const sameText = (text: string) => text.trim().toLocaleLowerCase();

function hasDuplicate(texts: readonly string[]): boolean {
  return new Set(texts.map(sameText)).size !== texts.length;
}

/** Why an edited field list cannot be saved, or null when it can. */
export function collectionFieldsProblem(
  fields: readonly CollectionField[],
): CollectionFieldsProblem | null {
  if (!fields.length) return "empty";
  if (fields.length > COLLECTION_FIELDS_MAX) return "tooMany";
  if (fields.some((field) => !field.name.trim())) return "unnamed";
  if (hasDuplicate(fields.map((field) => field.name))) return "duplicateName";
  for (const field of fields) {
    if (!collectionFieldHasOptions(field.type)) continue;
    const labels = (field.options ?? []).map((option) => option.label);
    if (labels.some((label) => !label.trim())) return "unnamedChoice";
    if (hasDuplicate(labels)) return "duplicateChoice";
    if (labels.length > COLLECTION_FIELD_OPTIONS_MAX) return "tooManyChoices";
  }
  return null;
}

export const collectionFieldHasOptions = (type: CollectionFieldType) =>
  type === "select" || type === "multi_select";

/** A choice while a person edits it. `option` is set for a choice the list already has. */
type CollectionOptionDraft = { key: string; label: string; option?: CollectionFieldOption };

/** A field while a person edits it. Keys never collide with field or option ids. */
export type CollectionFieldDraft = {
  key: string;
  field: CollectionField;
  options: CollectionOptionDraft[];
  added: boolean;
};

export function collectionFieldDrafts(fields: readonly CollectionField[]): CollectionFieldDraft[] {
  return fields.map((field) => ({
    key: `field:${field.id}`,
    field,
    options: (field.options ?? []).map((option) => ({
      key: `option:${option.id}`,
      label: option.label,
      option,
    })),
    added: false,
  }));
}

/**
 * The fields to save. A field or choice that was there keeps its id, so records keep its values;
 * new ones get fresh ids that cannot pick up values left by removed ones.
 */
export function collectionFieldsFromDrafts(
  drafts: readonly CollectionFieldDraft[],
  original: readonly CollectionField[],
  suffix?: () => string,
): CollectionField[] {
  const takenFields = new Set(original.map((field) => field.id));
  return drafts.map(({ field, options, added }) => {
    const name = field.name.trim();
    const id = added ? newCollectionId(name, takenFields, "field", suffix) : field.id;
    takenFields.add(id);
    const { options: _previous, ...rest } = field;
    if (!collectionFieldHasOptions(field.type)) return { ...rest, id, name };
    const takenOptions = new Set([
      ...(field.options ?? []).map((option) => option.id),
      ...options.flatMap((draft) => (draft.option ? [draft.option.id] : [])),
    ]);
    return {
      ...rest,
      id,
      name,
      options: options.map((draft) => {
        const label = draft.label.trim();
        if (draft.option) return { ...draft.option, label };
        const optionId = newCollectionId(label, takenOptions, "choice", suffix);
        takenOptions.add(optionId);
        return { id: optionId, label };
      }),
    };
  });
}

/** Moves the item at `index` one place up or down. */
export function moveCollectionFieldDraft<T>(drafts: readonly T[], index: number, by: -1 | 1): T[] {
  const next = [...drafts];
  const target = index + by;
  if (target < 0 || target >= next.length) return next;
  const [draft] = next.splice(index, 1);
  if (draft !== undefined) next.splice(target, 0, draft);
  return next;
}

/** Choice ids a record holds that the field no longer offers, so a person can clear them. */
export function collectionRetiredOptionIds(field: CollectionField, value: unknown): string[] {
  const offered = new Set((field.options ?? []).map((option) => option.id));
  const held = Array.isArray(value) ? value.map(String) : typeof value === "string" ? [value] : [];
  return held.filter((id) => id && !offered.has(id));
}
