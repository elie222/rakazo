import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { MacAppContext } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";
import { createNotesHandler } from "./notes.js";
import { NOTES_SCRIPT } from "./notes-script.js";

const destination = { accountId: "one", folderId: "books", accountName: "Personal", name: "Notes" };
const note = {
  id: "x-coredata://note/p1",
  title: "Groceries",
  folder: "Notes",
  modifiedAt: "2026-12-01T12:00:00.000Z",
};

function setup(answers: Record<string, MacHelperAnswer> = {}, confirmed = true) {
  const run = vi.fn(
    async ({ action }: { action: string }): Promise<MacHelperAnswer> =>
      answers[action] ?? { ok: true, data: action === "summary" ? note : destination },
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
    const { handler, context } = setup({ destination: { ok: false, error: "denied" } });
    expect(await handler.prepare(create, context)).toEqual({ status: "denied" });
    expect(context.confirm).not.toHaveBeenCalled();
  });

  it("keeps the Notes search in one row without changing the query", async () => {
    const query = "Team\u2028Folder\u2066X";
    const { handler, context, run } = setup({ search_notes: { ok: true, data: { notes: [] } } });
    const prepared = await handler.prepare({ action: "search_notes", input: { query } }, context);
    expect(context.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ detail: "Team ↵ Folder\\u{2066}X" }),
    );
    if (!("perform" in prepared)) throw new Error("expected a search");
    await prepared.perform();
    expect(run).toHaveBeenCalledWith({
      action: "search_notes",
      input: expect.objectContaining({ query }),
    });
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

  it.each(["before", "during"])("rejects a note revised %s the approved read", async (timing) => {
    let folder = note.folder;
    const account = { id: () => "account", name: () => "Personal" };
    const parent = { id: () => "parent", container: () => account };
    let modified = new Date(note.modifiedAt);
    const plaintext = vi.fn(() => {
      modified = new Date(modified.getTime() + 1000);
      return "Private";
    });
    const item = {
      id: () => note.id,
      name: () => note.title,
      container: () => ({ id: () => "folder", name: () => folder, container: () => parent }),
      modificationDate: () => modified,
      passwordProtected: () => false,
      plaintext,
    };
    const answer = vm.runInNewContext(`${NOTES_SCRIPT}\nanswer`, {
      ObjC: { import: () => {} },
      Application: () => ({ accounts: { id: () => ["account"] }, notes: { byId: () => item } }),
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
    if (timing === "before") folder = "Other";
    expect(await prepared.perform()).toEqual({ status: "unavailable" });
    expect(plaintext).toHaveBeenCalledTimes(timing === "before" ? 0 : 1);
  });

  it("names the note in the read confirmation and returns its text", async () => {
    const { handler, context } = setup({
      summary: {
        ok: true,
        data: {
          ...note,
          accountId: "one",
          accountName: "Personal",
          folder: "Work\u2028Notes",
          title: "\u202eGroceries\nList",
        },
      },
      read_note: { ok: true, data: { ...note, text: "Milk" } },
    });
    const prepared = await handler.prepare(
      { action: "read_note", input: { noteId: note.id } },
      context,
    );
    expect(context.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ detail: "Work Notes\nPersonal\nGroceries List" }),
    );
    if (!("perform" in prepared)) throw new Error("expected a confirmed read");
    expect(await prepared.perform()).toEqual({ status: "ok", data: { ...note, text: "Milk" } });
  });
});

it("reads search summaries by ID and drops locked, newly locked and removed notes", () => {
  const ids = ["deleted", "locked", "changing", "visible"];
  let checks = 0;
  const answer = vm.runInNewContext(`${NOTES_SCRIPT}\nanswer`, {
    ObjC: { import: () => {} },
    Application: () => ({
      notes: {
        whose: () => ({ id: () => ids }),
        byId: (id: string) => ({
          id: () => id,
          passwordProtected: () => {
            if (id === "deleted") throw Object.assign(new Error("gone"), { errorNumber: -1728 });
            return id === "locked" || (id === "changing" && ++checks > 1);
          },
          name: () => "a".repeat(511).concat("💬"),
          container: () => ({ name: () => "Folder" }),
          modificationDate: () => new Date(note.modifiedAt),
        }),
      },
    }),
  });
  expect(answer("search_notes", { query: "a", limit: 5 }).notes).toEqual([
    { id: "visible", title: "a".repeat(511), folder: "Folder", modifiedAt: note.modifiedAt },
  ]);
});

it("preserves indentation and escapes markup in the HTML sent to Notes", () => {
  let body = "";
  const folder = { id: () => destination.folderId, name: () => destination.name };
  const account = {
    id: () => destination.accountId,
    name: () => destination.accountName,
    defaultFolder: folder,
    folders: { byId: () => folder },
  };
  let current = account;
  const answer = vm.runInNewContext(`${NOTES_SCRIPT}\nanswer`, {
    ObjC: { import: () => {} },
    Application: () => ({
      defaultAccount: current,
      accounts: { byId: (id: string) => (id === account.id() ? account : undefined) },
      make: ({ at, withProperties }: { at: unknown; withProperties: { body: string } }) => {
        expect(at).toBe(folder);
        body = withProperties.body;
        return {
          id: () => note.id,
          name: () => note.title,
          container: () => ({ name: () => note.folder }),
          modificationDate: () => new Date(note.modifiedAt),
        };
      },
    }),
  });
  const approved = answer("destination", {});
  current = { ...account, id: () => "other" };
  answer("create_note", { ...approved, title: "A & B", text: "  a  b\n\n\t<x>" });
  expect(body).toContain("A &amp; B");
  expect(body).toContain("<pre><span>  a  b\n\n\t&lt;x&gt;</span></pre>");
});
