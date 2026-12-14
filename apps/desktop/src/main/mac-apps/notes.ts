import { NOTE_TEXT_MAX, NoteSummary, NotesOperation, NotesResults } from "@rakazo/contracts";
import { t } from "../i18n.js";
import { reportDesktopError } from "../system/monitoring.js";
import type { MacAppHandler } from "./mac-apps.js";
import { accountLabel, helperFailure, oneLine, previewField, UNAVAILABLE } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";
import { macScript, runMacHelper } from "./mac-helper.js";
import { NOTES_SCRIPT } from "./notes-script.js";

export type NotesAnswer = MacHelperAnswer;
type RunNotesScript = (request: {
  action: string;
  input?: unknown;
  signal?: AbortSignal;
}) => Promise<NotesAnswer>;

const SEARCH_LIMIT = 20;
const UNCERTAIN = { status: "uncertain" } as const;

// Only the action and a cause: the answer can quote notes or what the bot asked for.
function report(action: string, cause: string) {
  reportDesktopError(new Error(`Notes script failed (${action}: ${cause})`), "desktop.ipc", {
    "ipc.channel": "macApps",
  });
}

const runNotesScript: RunNotesScript = async ({ action, input, signal }) => {
  const answer = await runMacHelper(
    macScript(NOTES_SCRIPT),
    "notes",
    action,
    input,
    (error) => reportDesktopError(error, "desktop.ipc", { "ipc.channel": "macApps" }),
    signal,
  );
  if (signal?.aborted) return answer;
  // The script names an unexpected failure with macOS's error number.
  if (answer.ok || answer.error === "denied" || answer.error === "missing") return answer;
  report(action, answer.error);
  return { ok: false, error: "failed" };
};

function result<Action extends keyof typeof NotesResults>(
  action: Action,
  answer: NotesAnswer,
  write = false,
) {
  // Notes makes the note before reading it back, so any failure after access may follow a save.
  if (!answer.ok) return write && answer.error !== "denied" ? UNCERTAIN : helperFailure(answer);
  const parsed = NotesResults[action].safeParse(answer.data);
  if (parsed.success) return { status: "ok", data: parsed.data } as const;
  report(action, "answer doesn't match its contract");
  return write ? UNCERTAIN : ({ status: "unavailable" } as const);
}

/** The Mac's Notes app, reached by scripting it; each request is confirmed on the Mac first. */
export function createNotesHandler(run: RunNotesScript): MacAppHandler {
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

export const notesHandler = createNotesHandler(runNotesScript);
