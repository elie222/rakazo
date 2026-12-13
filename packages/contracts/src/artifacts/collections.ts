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
  options: z.array(CollectionFieldOptionSchema).max(50).optional(),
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
  fields: z.array(CollectionFieldSchema).min(1).max(60),
  views: z.array(CollectionViewSchema).max(20).optional(),
});
export type CreateCollectionInput = z.infer<typeof CreateCollectionInput>;

export const UpdateCollectionInput = z.object({
  collectionId: Id,
  name: z.string().trim().min(1).max(COLLECTION_NAME_MAX_LENGTH).optional(),
  icon: z.string().trim().max(40).nullable().optional(),
  iconColor: PageIconColorSchema.nullable().optional(),
  fields: z.array(CollectionFieldSchema).min(1).max(60).optional(),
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

function slugId(label: string, fallback: string): string {
  const slug = label
    .slice(0, ID_MAX * 4)
    .normalize("NFKD")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join("_")
    .slice(0, ID_MAX - 4);
  return (slug.endsWith("_") ? slug.slice(0, -1) : slug) || fallback;
}

function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}_${n}`;
    if (!taken.has(id)) return id;
  }
}

/**
 * An id for a new field, taken from its name and used by no field the list has had in this edit,
 * so records' saved values never land under another field.
 */
export function newCollectionFieldId(name: string, takenIds: Iterable<string>): string {
  return uniqueId(slugId(name, "field"), new Set(takenIds));
}

/**
 * Select options from one label per line. An option keeps its id when its label stays, or when
 * the line in its place was renamed, so records that chose it keep showing it.
 */
export function collectionOptionsFromLines(
  text: string,
  previous: readonly CollectionFieldOption[] = [],
): CollectionFieldOption[] {
  const labels: string[] = [];
  const seenLabels = new Set<string>();
  for (const line of text.split("\n")) {
    const label = line.trim().slice(0, ID_MAX);
    const key = label.toLocaleLowerCase();
    if (!label || seenLabels.has(key)) continue;
    seenLabels.add(key);
    labels.push(label);
  }
  const byLabel = new Map(previous.map((option) => [option.label.toLocaleLowerCase(), option]));
  const used = new Set<string>();
  const taken = new Set(previous.map((option) => option.id));
  return labels.slice(0, 50).map((label, index) => {
    const same = byLabel.get(label.toLocaleLowerCase());
    const inPlace = previous[index];
    const kept =
      same && !used.has(same.id)
        ? same
        : inPlace && !used.has(inPlace.id) && !seenLabels.has(inPlace.label.toLocaleLowerCase())
          ? inPlace
          : null;
    const id = kept ? kept.id : uniqueId(slugId(label, "option"), taken);
    used.add(id);
    taken.add(id);
    return { id, label, ...(kept?.color ? { color: kept.color } : {}) };
  });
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

/** Why an edited field list cannot be saved, or null when it can. */
export function collectionFieldsProblem(
  fields: readonly CollectionField[],
): "empty" | "unnamed" | "duplicateName" | null {
  if (!fields.length) return "empty";
  if (fields.some((field) => !field.name.trim())) return "unnamed";
  const names = new Set<string>();
  for (const field of fields) {
    const key = field.name.trim().toLocaleLowerCase();
    if (names.has(key)) return "duplicateName";
    names.add(key);
  }
  return null;
}

/** A field while a person edits it, with select options as one label per line. */
export type CollectionFieldDraft = {
  key: string;
  field: CollectionField;
  options: string;
  added: boolean;
};

export const collectionFieldHasOptions = (type: CollectionFieldType) =>
  type === "select" || type === "multi_select";

export function collectionFieldDrafts(fields: readonly CollectionField[]): CollectionFieldDraft[] {
  return fields.map((field) => ({
    key: field.id,
    field,
    options: (field.options ?? []).map((option) => option.label).join("\n"),
    added: false,
  }));
}

/** The fields to save: new ones get ids no field of this list has had, option ids are kept. */
export function collectionFieldsFromDrafts(
  drafts: readonly CollectionFieldDraft[],
  original: readonly CollectionField[],
): CollectionField[] {
  const taken = new Set(original.map((field) => field.id));
  return drafts.map(({ field, options, added }) => {
    const name = field.name.trim();
    const id = added ? newCollectionFieldId(name, taken) : field.id;
    taken.add(id);
    const { options: previous, ...rest } = field;
    return {
      ...rest,
      id,
      name,
      ...(collectionFieldHasOptions(field.type)
        ? { options: collectionOptionsFromLines(options, previous) }
        : {}),
    };
  });
}

/** Moves the draft at `index` one place up or down. */
export function moveCollectionFieldDraft<T>(drafts: readonly T[], index: number, by: -1 | 1): T[] {
  const next = [...drafts];
  const target = index + by;
  if (target < 0 || target >= next.length) return next;
  const [draft] = next.splice(index, 1);
  if (draft !== undefined) next.splice(target, 0, draft);
  return next;
}
