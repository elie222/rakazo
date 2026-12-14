import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { MacAppContext } from "./mac-apps.js";
import type { NotesAnswer } from "./notes.js";
import { createNotesHandler } from "./notes.js";
import { NOTES_SCRIPT } from "./notes-script.js";

const note = {
  id: "x-coredata://note/p1",
  title: "Groceries",
  folder: "Notes",
  modifiedAt: "2026-12-01T12:00:00.000Z",
};

function setup(answers: Record<string, NotesAnswer> = {}, confirmed = true) {
  const run = vi.fn(
    async ({ action }: { action: string }): Promise<NotesAnswer> =>
      answers[action] ?? { ok: true, data: action === "summary" ? note : true },
  );
  const context = {
    helper: vi.fn(),
    confirm: vi.fn(async () => confirmed),
  } satisfies MacAppContext;
  return { run, context, handler: createNotesHandler(run) };
}

const create = { action: "create_note", input: { title: "Groceries", text: "Milk" } };

describe("notes handler", () => {
  it("reports a refused Automation permission before asking the person", async () => {
    const { handler, context } = setup({ access: { ok: false, error: "denied" } });
    expect(await handler.prepare(create, context)).toEqual({ status: "denied" });
    expect(context.confirm).not.toHaveBeenCalled();
  });

  it("writes nothing when the person cancels", async () => {
    const { handler, context, run } = setup({}, false);
    expect(await handler.prepare(create, context)).toEqual({ status: "cancelled" });
    expect(run).not.toHaveBeenCalledWith(expect.objectContaining({ action: "create_note" }));
  });

  it("treats a failed write as uncertain, since Notes saves before it reads back", async () => {
    const { handler, context } = setup({ create_note: { ok: false, error: "missing" } });
    const prepared = await handler.prepare(create, context);
    if (!("perform" in prepared)) throw new Error("expected a confirmed write");
    expect(await prepared.perform()).toEqual({ status: "uncertain" });
  });

  it("does not read a note moved to another folder after approval", async () => {
    let folder = note.folder;
    const plaintext = vi.fn(() => "Private");
    const item = {
      id: () => note.id,
      name: () => note.title,
      container: () => ({ name: () => folder }),
      modificationDate: () => new Date(note.modifiedAt),
      passwordProtected: () => false,
      plaintext,
    };
    const answer = vm.runInNewContext(`${NOTES_SCRIPT}\nanswer`, {
      ObjC: { import: () => {} },
      Application: () => ({ notes: { byId: () => item } }),
    });
    const handler = createNotesHandler(async ({ action, input }) => {
      try {
        return { ok: true, data: answer(action, input) };
      } catch (error) {
        if ((error as Error).message !== "missing") throw error;
        return { ok: false, error: "missing" };
      }
    });
    const prepared = await handler.prepare(
      { action: "read_note", input: { noteId: note.id } },
      setup().context,
    );
    if (!("perform" in prepared)) throw new Error("expected a confirmed read");
    folder = "Other";
    expect(await prepared.perform()).toEqual({ status: "unavailable" });
    expect(plaintext).not.toHaveBeenCalled();
  });

  it("names the note in the read confirmation and returns its text", async () => {
    const { handler, context } = setup({
      summary: {
        ok: true,
        data: { ...note, folder: "Work\u2028Notes", title: "\u202eGroceries\nList" },
      },
      read_note: { ok: true, data: { ...note, text: "Milk" } },
    });
    const prepared = await handler.prepare(
      { action: "read_note", input: { noteId: note.id } },
      context,
    );
    expect(context.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ detail: "Work Notes\nGroceries List" }),
    );
    if (!("perform" in prepared)) throw new Error("expected a confirmed read");
    expect(await prepared.perform()).toEqual({ status: "ok", data: { ...note, text: "Milk" } });
  });
});
