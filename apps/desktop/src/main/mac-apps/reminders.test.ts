import type { CalendarOperation } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { MacAppContext } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";
import { remindersHandler } from "./reminders.js";

const errands = { accountId: "icloud", listId: "errands" };
const lists = [
  { ...errands, name: "Errands", accountName: "iCloud", writable: true },
  { accountId: "icloud", listId: "shared", name: "Shared", accountName: "iCloud", writable: false },
];

function context(commands: Record<string, MacHelperAnswer> = {}, confirmed = true) {
  const defaults: Record<string, MacHelperAnswer> = {
    access: { ok: true, data: true },
    lists: { ok: true, data: lists },
    reminder: { ok: true, data: { id: "milk", title: "Buy milk" } },
  };
  const helper = vi.fn(
    async (command: string): Promise<MacHelperAnswer> =>
      commands[command] ?? defaults[command] ?? { ok: false, error: "failed" },
  );
  const confirm = vi.fn(async () => confirmed);
  return { helper, confirm } satisfies MacAppContext;
}

const complete = (reminderId = "milk", list = errands): CalendarOperation => ({
  action: "complete_reminder",
  input: { list, reminderId },
});

async function run(operation: unknown, ctx: MacAppContext) {
  const prepared = await remindersHandler.prepare(operation, ctx);
  return "perform" in prepared ? prepared.perform() : prepared;
}

describe("remindersHandler", () => {
  it("leaves event calendars to their own handler", async () => {
    const ctx = context();
    const operation = { action: "list_calendars", input: { source: "device" } };
    expect(await run(operation, ctx)).toEqual({ status: "unsupported" });
    expect(ctx.helper).not.toHaveBeenCalled();
  });

  it("names the reminder and list in the confirmation and completes only after it", async () => {
    const ctx = context({ "complete-reminder": { ok: true, data: "milk" } });
    expect(await run(complete(), ctx)).toEqual({
      status: "ok",
      data: { id: "milk", list: errands },
    });
    expect(ctx.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Complete reminder?", detail: "Buy milk\nErrands\niCloud" }),
    );
  });

  it("confirms and completes the full title even when the list preview was clipped", async () => {
    const title = `${"Long ".repeat(110)}end`;
    const ctx = context({
      reminder: { ok: true, data: { id: "milk", title } },
      "complete-reminder": { ok: true, data: "milk" },
    });
    expect(await run(complete(), ctx)).toMatchObject({ status: "ok" });
    expect(ctx.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.stringContaining(title) }),
    );
    expect(ctx.helper).toHaveBeenLastCalledWith("complete-reminder", {
      target: errands,
      id: "milk",
      title,
    });
  });

  it("binds completion to the title seen before an edit", async () => {
    const ctx = context();
    const prepared = await remindersHandler.prepare(complete(), ctx);
    if (!("perform" in prepared)) throw new Error("expected approved completion");
    ctx.helper.mockImplementation(async (_command, ...args: unknown[]) =>
      (args[0] as { title: string }).title === "Changed task"
        ? { ok: true, data: "milk" }
        : { ok: false, error: "target" },
    );
    expect(await prepared.perform()).toEqual({ status: "unavailable" });
    expect(ctx.helper).toHaveBeenLastCalledWith("complete-reminder", {
      target: errands,
      id: "milk",
      title: "Buy milk",
    });
  });

  it("asks nothing for a reminder that is not in the chosen list", async () => {
    const ctx = context({ reminder: { ok: false, error: "identifier" } });
    expect(await run(complete("bread"), ctx)).toEqual({ status: "unavailable" });
    expect(ctx.confirm).not.toHaveBeenCalled();
  });

  it("refuses a list that cannot be written without asking", async () => {
    const ctx = context();
    expect(await run(complete("milk", { accountId: "icloud", listId: "shared" }), ctx)).toEqual({
      status: "denied",
    });
    expect(ctx.confirm).not.toHaveBeenCalled();
  });
});

it("shares no names when the person cancels discovery", async () => {
  const ctx = context({}, false);
  expect(await run({ action: "list_reminders", input: {} }, ctx)).toEqual({ status: "cancelled" });
  expect(ctx.helper).not.toHaveBeenCalled();
});

it("keeps synced list and account names on their own lines during read approval", async () => {
  const ctx = context(
    {
      lists: {
        ok: true,
        data: [{ ...lists[0], name: "Errands\nWork\u202e", accountName: "Home\u2029Account" }],
      },
    },
    false,
  );
  await run({ action: "list_reminders", input: { list: errands } }, ctx);
  expect(ctx.confirm).toHaveBeenCalledWith(
    expect.objectContaining({ detail: "Errands Work\nHome Account" }),
  );
});
