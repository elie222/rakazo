import * as z from "zod";

const key = z.string().min(1).max(512);
const label = z.string().max(512);

export const NOTE_TEXT_MAX = 20_000;

export const NotesActions = {
  search_notes: z.strictObject({
    query: z.string().trim().min(1).max(200),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  read_note: z.strictObject({ noteId: key }),
  create_note: z.strictObject({
    title: z.string().trim().min(1).max(300),
    text: z.string().max(NOTE_TEXT_MAX),
  }),
};

export const NotesOperation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("search_notes"), input: NotesActions.search_notes }),
  z.strictObject({ action: z.literal("read_note"), input: NotesActions.read_note }),
  z.strictObject({ action: z.literal("create_note"), input: NotesActions.create_note }),
]);
export type NotesOperation = z.infer<typeof NotesOperation>;

export const NoteSummary = z.object({
  id: key,
  title: label,
  folder: label,
  modifiedAt: z.iso.datetime({ offset: true }),
});

export const NotesResults = {
  search_notes: z.object({
    notes: z.array(NoteSummary).max(50),
    truncated: z.boolean().optional(),
  }),
  read_note: NoteSummary.extend({
    text: z.string().max(NOTE_TEXT_MAX),
    truncated: z.boolean().optional(),
  }),
  create_note: NoteSummary,
};
