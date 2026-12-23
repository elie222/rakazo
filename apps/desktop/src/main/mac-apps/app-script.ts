import { MailResults, NotesResults } from "@rakazo/contracts";
import { reportDesktopError } from "../system/monitoring.js";
import { helperFailure } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";
import { macScript, runMacHelper } from "./mac-helper.js";

const results: typeof MailResults & typeof NotesResults = { ...MailResults, ...NotesResults };
export type RunScript = (request: {
  action: string;
  input?: unknown;
  signal?: AbortSignal;
}) => Promise<MacHelperAnswer>;

const UNCERTAIN = { status: "uncertain" } as const;

// Only the action and a cause: the answer can quote private data or what the bot asked for.
function report(action: string, cause: string) {
  reportDesktopError(new Error(`Mac script failed (${action}: ${cause})`), "desktop.ipc", {
    "ipc.channel": "macApps",
  });
}

export function appScript(app: "mail" | "notes", script: string): RunScript {
  return async ({ action, input, signal }) => {
    const answer = await runMacHelper(
      macScript(script),
      app,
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
}
export function result<Action extends keyof typeof results>(
  action: Action,
  answer: MacHelperAnswer,
  write = false,
) {
  // A write can succeed before the script fails to return its result.
  if (!answer.ok) return write && answer.error !== "denied" ? UNCERTAIN : helperFailure(answer);
  const parsed = results[action].safeParse(answer.data);
  if (parsed.success) return { status: "ok", data: parsed.data } as const;
  report(action, "answer doesn't match its contract");
  return write ? UNCERTAIN : ({ status: "unavailable" } as const);
}
