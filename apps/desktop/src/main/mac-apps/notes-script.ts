/**
 * Runs in `osascript -l JavaScript` through `runMacHelper`, so it answers as the Swift helper does:
 * the command as an argument, the input as JSON on stdin, and one JSON line back. Nothing a bot
 * writes becomes script source or shows in the process list. Notes has no framework API; scripting
 * it is the only way in.
 */
export const NOTES_SCRIPT = `
ObjC.import("Foundation");
function run(argv) {
  const stdin = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const input = JSON.parse($.NSString.alloc.initWithDataEncoding(stdin, $.NSUTF8StringEncoding).js);
  try {
    return JSON.stringify({ ok: answer(argv[1], input) });
  } catch (error) {
    // macOS errors: -1743 is a refused Automation permission, -1728 an object that isn't there.
    if (error.errorNumber === -1743) return JSON.stringify({ error: "denied" });
    if (error.errorNumber === -1728 || error.message === "locked" || error.message === "missing")
      return JSON.stringify({ error: "missing" });
    return JSON.stringify({ error: error.errorNumber ? "failed " + error.errorNumber : "failed" });
  }
}

function answer(command, input) {
  const Notes = Application("Notes");
  // Notes titles a note with its whole first line.
  const short = (text) => text.slice(0, 500);
  const summary = (note) => ({
    id: note.id(),
    title: short(note.name()),
    folder: short(note.container().name()),
    modifiedAt: note.modificationDate().toISOString(),
  });
  const escape = (text) =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  switch (command) {
    case "access":
      Notes.defaultAccount.name();
      return true;
    case "summary": {
      const note = Notes.notes.byId(input.noteId);
      if (note.passwordProtected()) throw new Error("locked");
      return summary(note);
    }
    case "search_notes": {
      const query = input.query;
      const found = Notes.notes.whose({
        _or: [{ name: { _contains: query } }, { plaintext: { _contains: query } }],
      });
      // One Apple event per property for every match, rather than several per note.
      const locked = found.passwordProtected();
      const ids = found.id();
      const names = found.name();
      const folders = found.container.name();
      const dates = found.modificationDate();
      const visible = ids.flatMap((id, i) =>
        locked[i]
          ? []
          : [
              {
                id,
                title: short(names[i]),
                folder: short(folders[i]),
                modifiedAt: dates[i].toISOString(),
              },
            ],
      );
      return {
        notes: visible.slice(0, input.limit),
        truncated: visible.length > input.limit,
      };
    }
    case "read_note": {
      const note = Notes.notes.byId(input.noteId);
      if (note.passwordProtected()) throw new Error("locked");
      const current = summary(note);
      if (current.title !== input.title || current.folder !== input.folder ||
          current.modifiedAt !== input.modifiedAt) throw new Error("missing");
      const text = note.plaintext();
      return {
        ...current,
        text: text.slice(0, input.max),
        truncated: text.length > input.max,
      };
    }
    case "create_note": {
      const lines = input.text.split(/\\r?\\n/).map((line) => "<div>" + (escape(line) || "<br>") + "</div>");
      const body = "<div><h1>" + escape(input.title) + "</h1></div>" + lines.join("");
      const note = Notes.make({
        new: "note",
        at: Notes.defaultAccount.defaultFolder,
        withProperties: { body },
      });
      return summary(note);
    }
  }
  throw new Error("unsupported");
}
`;
