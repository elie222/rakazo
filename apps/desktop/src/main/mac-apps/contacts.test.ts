import { describe, expect, it, vi } from "vitest";
import { contactsHandler } from "./contacts.js";
import type { MacAppContext } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";

const search = { action: "search_contacts", input: { query: "Ada" } };
const ada = { name: "Ada Lovelace", emails: ["ada@example.test"], phones: [] };

function context(commands: Record<string, MacHelperAnswer> = {}, confirmed = true) {
  const helper = vi.fn(
    async (command: string): Promise<MacHelperAnswer> =>
      commands[command] ??
      (command === "access" ? { ok: true, data: true } : { ok: false, error: "failed" }),
  );
  const confirm = vi.fn(async () => confirmed);
  return { helper, confirm } satisfies MacAppContext;
}

async function run(operation: unknown, ctx: MacAppContext) {
  const prepared = await contactsHandler.prepare(operation, ctx);
  return "perform" in prepared ? prepared.perform() : prepared;
}

describe("contactsHandler", () => {
  it("shows controls visibly and searches the original contact query", async () => {
    const query = "Ada\r\nWork\u202e123";
    const ctx = context({ search: { ok: true, data: [] } });
    await run({ action: "search_contacts", input: { query } }, ctx);
    expect(ctx.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ detail: "Ada ↵ Work\\u{202e}123" }),
    );
    expect(ctx.helper).toHaveBeenCalledWith("search", expect.objectContaining({ query }));
  });

  it("reports a refused permission as denied before asking the person", async () => {
    const ctx = context({ access: { ok: false, error: "denied" } });
    expect(await run(search, ctx)).toEqual({ status: "denied" });
    expect(ctx.confirm).not.toHaveBeenCalled();
  });

  it("searches only after the person allows it, showing what is searched", async () => {
    const ctx = context({ search: { ok: true, data: [ada] } }, false);
    expect(await run(search, ctx)).toEqual({ status: "cancelled" });
    expect(ctx.confirm).toHaveBeenCalledWith(expect.objectContaining({ detail: "Ada" }));
    expect(ctx.helper).not.toHaveBeenCalledWith("search", expect.anything());
  });

  it("returns only well-formed contacts and says when more matched", async () => {
    const many = Array.from({ length: 26 }, (_, index) => ({
      ...ada,
      name: `Example ${index + 1}`,
    }));
    const ctx = context({ search: { ok: true, data: [{ id: "" }, ...many] } });
    expect(await run(search, ctx)).toEqual({
      status: "ok",
      data: { contacts: many.slice(0, 25), truncated: true },
    });
  });
});
