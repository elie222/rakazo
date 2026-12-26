import { SCRIPT_TEXT } from "./mac-helper.js";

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
  ${SCRIPT_TEXT}
  const summary = (note) => ({
    id: note.id(),
    title: short(note.name()),
    folder: short(note.container().name()),
    modifiedAt: note.modificationDate().toISOString(),
  });
  const readSummary = (note) => {
    const item = summary(note);
    const accounts = Notes.accounts.id();
    let parent = note.container();
    const seen = new Set();
    for (;;) {
      const id = parent.id();
      if (accounts.includes(id)) return { ...item, accountId: id, accountName: parent.name() };
      if (!id || seen.has(id)) throw new Error("missing");
      seen.add(id);
      parent = parent.container();
    }
  };
  const escape = (text) =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  switch (command) {
    case "access":
      Notes.defaultAccount.name();
      return true;
    case "destination": {
      const account = Notes.accounts.byId(Notes.defaultAccount.id());
      const folder = account.folders.byId(account.defaultFolder.id());
      return { accountId: account.id(), folderId: folder.id(), accountName: account.name(), name: folder.name() };
    }
    case "summary": {
      const note = Notes.notes.byId(input.noteId);
      if (note.passwordProtected()) throw new Error("locked");
      return readSummary(note);
    }
    case "search_notes": {
      const query = input.query;
      const found = Notes.notes.whose({
        _or: [{ name: { _contains: query } }, { plaintext: { _contains: query } }],
      });
      // Sync can reorder the live query between Apple events. Reopen each match by ID.
      const notes = [];
      for (const id of found.id()) {
        try {
          const note = Notes.notes.byId(id);
          if (note.passwordProtected() !== false) continue;
          const item = summary(note);
          if (item.id !== id || note.passwordProtected() !== false) continue;
          if (notes.length === input.limit) return { notes, truncated: true };
          notes.push(item);
        } catch (error) {
          if (error.errorNumber !== -1728) throw error;
        }
      }
      return { notes, truncated: false };
    }
    case "read_note": {
      const note = Notes.notes.byId(input.noteId);
      const checkApproval = () => {
        const current = readSummary(note);
        if (current.accountId !== input.accountId || current.accountName !== input.accountName ||
            current.id !== input.noteId || current.title !== input.title ||
            current.folder !== input.folder || current.modifiedAt !== input.modifiedAt ||
            note.passwordProtected() !== false) throw new Error("missing");
        return current;
      };
      checkApproval();
      const text = note.plaintext();
      const current = checkApproval();
      return {
        ...current,
        text: clip(text, input.max),
        truncated: text.length > input.max,
      };
    }
    case "create_note": {
      const body = "<div><h1>" + escape(input.title) + "</h1></div><pre><span>" +
        escape(input.text) + "</span></pre>";
      const account = Notes.accounts.byId(input.accountId);
      const folder = account.folders.byId(input.folderId);
      if (account.id() !== input.accountId || folder.id() !== input.folderId ||
          account.name() !== input.accountName || folder.name() !== input.name) throw new Error("missing");
      const note = Notes.make({
        new: "note",
        at: folder,
        withProperties: { body },
      });
      return summary(note);
    }
  }
  throw new Error("unsupported");
}
`;
