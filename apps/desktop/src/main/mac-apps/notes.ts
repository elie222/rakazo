import { NOTE_TEXT_MAX, NoteSummary, NotesOperation } from "@rakazo/contracts";
import { t } from "../i18n.js";
import type { RunScript } from "./app-script.js";
import { appScript, result } from "./app-script.js";
import type { MacAppHandler } from "./mac-apps.js";
import { accountLabel, helperFailure, oneLine, previewField, UNAVAILABLE } from "./mac-apps.js";
import { NOTES_SCRIPT } from "./notes-script.js";

const SEARCH_LIMIT = 20;
/** The Mac's Notes app, reached by scripting it; each request is confirmed on the Mac first. */
export function createNotesHandler(run: RunScript): MacAppHandler {
  return {
    async prepare(input, { confirm, signal }) {
      const parsed = NotesOperation.safeParse(input);
      if (!parsed.success) return { status: "unavailable" };
      const operation = parsed.data;

      if (operation.action === "read_note") {
        // Also where macOS asks for Automation access the first time.
        const summary = await run({ action: "summary", signal, input: operation.input });
        if (!summary.ok) return helperFailure(summary);
        const note = NoteSummary.safeParse(summary.data);
        if (!note.success || note.data.id !== operation.input.noteId) return UNAVAILABLE;
        const { accountId, accountName } = summary.data as Record<string, unknown>;
        if (
          typeof accountId !== "string" ||
          !accountId ||
          typeof accountName !== "string" ||
          !oneLine(accountName)
        )
          return UNAVAILABLE;
        const title = oneLine(note.data.title);
        const folder = oneLine(note.data.folder);
        if (!title || !folder) return UNAVAILABLE;
        if (
          !(await confirm({
            title: t("Read note?"),
            detail: [accountLabel({ name: folder, accountName }), title].join("\n"),
            action: t("Allow"),
          }))
        )
          return { status: "cancelled" };
        return {
          perform: async () =>
            result(
              "read_note",
              await run({
                action: "read_note",
                input: {
                  ...operation.input,
                  ...note.data,
                  accountId,
                  accountName,
                  max: NOTE_TEXT_MAX,
                },
              }),
            ),
        };
      }

      const access = await run({
        action: operation.action === "create_note" ? "destination" : "access",
        signal,
      });
      if (!access.ok) return helperFailure(access);

      if (operation.action === "search_notes") {
        if (
          !(await confirm({
            title: t("Search notes?"),
            detail: previewField(operation.input.query),
            action: t("Allow"),
          }))
        )
          return { status: "cancelled" };
        const limit = operation.input.limit ?? SEARCH_LIMIT;
        return {
          perform: async () =>
            result(
              "search_notes",
              await run({ action: "search_notes", input: { ...operation.input, limit } }),
            ),
        };
      }

      const { accountId, folderId, accountName, name } = (access.data ?? {}) as Record<
        string,
        unknown
      >;
      if (
        typeof accountId !== "string" ||
        !accountId ||
        typeof folderId !== "string" ||
        !folderId ||
        typeof name !== "string" ||
        !oneLine(name) ||
        typeof accountName !== "string" ||
        !oneLine(accountName)
      )
        return UNAVAILABLE;
      const target = { accountId, folderId, accountName, name };
      const { title, text } = operation.input;
      if (
        !(await confirm({
          title: t("Add note?"),
          detail: [accountLabel(target), previewField(title), previewField(text)]
            .filter(Boolean)
            .join("\n\n"),
          action: t("Add"),
        }))
      )
        return { status: "cancelled" };
      return {
        perform: async () =>
          result(
            "create_note",
            await run({ action: "create_note", input: { ...operation.input, ...target } }),
            true,
          ),
      };
    },
  };
}

export const notesHandler = createNotesHandler(appScript("notes", NOTES_SCRIPT));
