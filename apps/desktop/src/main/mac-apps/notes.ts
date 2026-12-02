import { NOTE_TEXT_MAX, NotesOperation, NotesResults } from "@rakazo/contracts";
import { t } from "../i18n.js";
import { reportDesktopError } from "../system/monitoring.js";
import type { MacAppHandler } from "./mac-apps.js";
import { helperFailure } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";
import { macScript, runMacHelper } from "./mac-helper.js";
import { NOTES_SCRIPT } from "./notes-script.js";

export type NotesAnswer = MacHelperAnswer;
export type RunNotesScript = (request: { action: string; input?: unknown }) => Promise<NotesAnswer>;

const SEARCH_LIMIT = 20;
const UNCERTAIN = { status: "uncertain" } as const;
const PREVIEW_MAX = 500;

// Only the action and a cause: the answer can quote notes or what the bot asked for.
function report(action: string, cause: string) {
  reportDesktopError(new Error(`Notes script failed (${action}: ${cause})`), "desktop.ipc", {
    "ipc.channel": "macApps",
  });
}

export const runNotesScript: RunNotesScript = async ({ action, input }) => {
  const answer = await runMacHelper(macScript(NOTES_SCRIPT), "notes", action, input, (error) =>
    reportDesktopError(error, "desktop.ipc", { "ipc.channel": "macApps" }),
  );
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

const preview = (text: string) =>
  text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX)}…` : text;

/** The Mac's Notes app, reached by scripting it; each request is confirmed on the Mac first. */
export function createNotesHandler(run: RunNotesScript): MacAppHandler {
  return {
    async prepare(input, { confirm }) {
      const parsed = NotesOperation.safeParse(input);
      if (!parsed.success) return { status: "unavailable" };
      const operation = parsed.data;

      if (operation.action === "read_note") {
        // Also where macOS asks for Automation access the first time.
        const title = await run({ action: "title", input: operation.input });
        if (!title.ok) return helperFailure(title);
        if (
          !(await confirm({
            title: t("Read note?"),
            detail: typeof title.data === "string" ? title.data : "",
            action: t("Allow"),
          }))
        )
          return { status: "cancelled" };
        return {
          perform: async () =>
            result(
              "read_note",
              await run({ action: "read_note", input: { ...operation.input, max: NOTE_TEXT_MAX } }),
            ),
        };
      }

      const access = await run({ action: "access" });
      if (!access.ok) return helperFailure(access);

      if (operation.action === "search_notes") {
        if (
          !(await confirm({
            title: t("Search notes?"),
            detail: operation.input.query,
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

      const { title, text } = operation.input;
      if (
        !(await confirm({
          title: t("Add note?"),
          detail: [title, preview(text)].filter(Boolean).join("\n\n"),
          action: t("Add"),
        }))
      )
        return { status: "cancelled" };
      return {
        perform: async () =>
          result("create_note", await run({ action: "create_note", input: operation.input }), true),
      };
    },
  };
}

export const notesHandler = createNotesHandler(runNotesScript);
