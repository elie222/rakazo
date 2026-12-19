import { randomUUID } from "node:crypto";
import type { TicketFieldType, TicketFieldValue } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, ensureBoard, findTicket, runAsTenant, toTicketDto } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTicketField,
  removeTicketField,
  TicketFieldError,
  updateTicketField,
} from "./ticket-fields.js";
import {
  createTicket,
  createTicketWithFieldNames,
  getTicket,
  listBoardTickets,
  updateTicket,
  updateTicketWithFieldNames,
} from "./ticket-tools.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("ticket fields (PostgreSQL)", () => {
  const suffix = randomUUID().slice(0, 8);
  const organizationId = `fields-org-${suffix}`;
  const userId = `fields-user-${suffix}`;
  let spaceId: string;
  const onTicketChange = vi.fn(async () => {});
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let fixtures: PrismaClient;
  let botId: string;
  let otherBoardFieldId: string;

  const deps = () => ({ prisma, onTicketChange });
  const asUser = <T>(work: () => Promise<T>) => runAsTenant({ spaceId, userId }, work);
  const newField = (
    input: {
      name: string;
      type?: TicketFieldType;
      required?: boolean;
      choices?: string[];
      defaultValue?: TicketFieldValue;
    },
    space = spaceId,
  ) =>
    asUser(() =>
      createTicketField(deps(), { type: "text", required: false, ...input, spaceId: space }),
    );
  const newTicket = (fields?: Record<string, unknown>) =>
    asUser(() =>
      createTicket(deps(), { spaceId, userId, botId, title: `Ticket ${randomUUID()}`, fields }),
    );
  const edit = (id: string, fields: Record<string, unknown>) =>
    asUser(() => updateTicket(deps(), { spaceId, userId, botId, id, fields }));
  const read = async (id: string) =>
    asUser(async () => {
      const board = await ensureBoard(prisma, spaceId);
      const row = await findTicket(prisma, spaceId, board, { id });
      return toTicketDto(row!, board.ticketPrefix);
    });
  const ticketOf = (result: Awaited<ReturnType<typeof newTicket>>) => {
    if ("error" in result) throw new Error(result.error);
    return result.ticket;
  };
  const rejection = async (work: Promise<unknown>) => {
    const error = await work.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(TicketFieldError);
    return error as TicketFieldError;
  };

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
    fixtures = asSystem(prisma);
    await fixtures.user.create({
      data: { id: userId, name: "Fields", email: `${userId}@example.test` },
    });
    await fixtures.organization.create({
      data: { id: organizationId, name: "Fields", slug: organizationId, createdAt: new Date() },
    });
  });

  // Each case gets its own board, since a required field applies to every ticket on it.
  beforeEach(async () => {
    spaceId = `fields-space-${randomUUID()}`;
    const otherSpaceId = `fields-other-${randomUUID()}`;
    for (const id of [spaceId, otherSpaceId])
      await fixtures.space.create({
        data: { id, organizationId, name: id, createdByUserId: userId },
      });
    botId = (await fixtures.bot.create({ data: { spaceId, userId, name: "Bot", color: "blue" } }))
      .id;
    otherBoardFieldId = (
      await runAsTenant({ spaceId: otherSpaceId, userId }, () =>
        createTicketField(deps(), {
          spaceId: otherSpaceId,
          name: "Elsewhere",
          type: "text",
          required: false,
        }),
      )
    ).id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await fixtures.organization.deleteMany({ where: { id: organizationId } });
    await fixtures.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
    await db.pool.end();
  });

  it("refuses a ticket without a value for a required field, and stores the one it is given", async () => {
    const field = await newField({ name: "Team", required: true });
    expect(await newTicket()).toEqual({ error: "Team is required." });
    const ticket = ticketOf(await newTicket({ [field.id]: "  Core " }));
    expect(ticket.fields).toEqual({ [field.id]: "Core" });
    expect((await read(ticket.id)).fields).toEqual({ [field.id]: "Core" });
  });

  it("writes the default to every ticket without a value when a field is created required", async () => {
    const tickets = [ticketOf(await newTicket()), ticketOf(await newTicket())];
    const field = await newField({
      name: "Points",
      type: "number",
      required: true,
      defaultValue: 3,
    });
    for (const ticket of tickets) expect((await read(ticket.id)).fields[field.id]).toBe(3);
  });

  it("backfills a date default as the same calendar day whatever the server time zone", async () => {
    const ticket = ticketOf(await newTicket());
    const field = await newField({
      name: "Due",
      type: "date",
      required: true,
      defaultValue: "2028-02-29",
    });
    expect((await read(ticket.id)).fields[field.id]).toBe("2028-02-29");
  });

  it("asks for a default when a field is created required and tickets exist", async () => {
    ticketOf(await newTicket());
    const error = await rejection(newField({ name: "Owner", required: true }));
    expect(error.code).toBe("ticket_field.default_required");
    expect(await fixtures.ticketField.count({ where: { name: "Owner", spaceId } })).toBe(0);
  });

  it("backfills only the tickets that lack a value when an optional field becomes required", async () => {
    const field = await newField({ name: "Area", choices: ["Core", "Web"] });
    const withValue = ticketOf(await newTicket({ [field.id]: "Web" }));
    const without = ticketOf(await newTicket());
    await asUser(() =>
      updateTicketField(deps(), { spaceId, id: field.id, required: true, defaultValue: "Core" }),
    );
    expect((await read(withValue.id)).fields[field.id]).toBe("Web");
    expect((await read(without.id)).fields[field.id]).toBe("Core");
    expect(
      (await asUser(() => prisma.ticketField.findUniqueOrThrow({ where: { id: field.id } })))
        .required,
    ).toBe(true);
  });

  it("refuses to make a field required without a default while tickets lack a value", async () => {
    const field = await newField({ name: "Reviewer" });
    ticketOf(await newTicket());
    const error = await rejection(
      asUser(() => updateTicketField(deps(), { spaceId, id: field.id, required: true })),
    );
    expect(error.code).toBe("ticket_field.default_required");
    expect(
      (await asUser(() => prisma.ticketField.findUniqueOrThrow({ where: { id: field.id } })))
        .required,
    ).toBe(false);
  });

  it("makes a field required without a default when every ticket has a value", async () => {
    const field = await newField({ name: "Sprint", type: "number" });
    const ticket = ticketOf(await newTicket({ [field.id]: 7 }));
    await asUser(() => updateTicketField(deps(), { spaceId, id: field.id, required: true }));
    expect((await read(ticket.id)).fields[field.id]).toBe(7);
  });

  it("clears an optional value but never a required one", async () => {
    const optional = await newField({ name: "Notes" });
    const required = await newField({ name: "Kind", required: true, defaultValue: "bug" });
    const ticket = ticketOf(await newTicket({ [required.id]: "bug", [optional.id]: "x" }));
    const refused = await edit(ticket.id, { [required.id]: null });
    expect(refused).toEqual({ error: "Kind is required and cannot be cleared." });
    const cleared = await edit(ticket.id, { [optional.id]: null });
    expect(cleared).toHaveProperty("ticket.fields", { [required.id]: "bug" });
  });

  it("changes only the listed fields and stores each type in its own column", async () => {
    const day = await newField({ name: "Due", type: "date" });
    const amount = await newField({ name: "Cost", type: "number" });
    const ticket = ticketOf(await newTicket({ [amount.id]: 1.5 }));
    const updated = await edit(ticket.id, { [day.id]: "2028-02-29" });
    expect(updated).toHaveProperty("ticket.fields", { [amount.id]: 1.5, [day.id]: "2028-02-29" });
    expect(Date.parse(ticketOf(updated).updatedAt)).toBeGreaterThan(Date.parse(ticket.updatedAt));
    const [stored] = await fixtures.ticketFieldValue.findMany({
      where: { ticketId: ticket.id, fieldId: day.id },
    });
    expect(stored).toMatchObject({ textValue: null, numberValue: null });
    expect(stored?.dateValue?.toISOString()).toBe("2028-02-29T00:00:00.000Z");
  });

  it("rejects a value that does not fit the field's type", async () => {
    const day = await newField({ name: "Start", type: "date" });
    const ticket = ticketOf(await newTicket());
    expect(await edit(ticket.id, { [day.id]: "2026-02-30" })).toHaveProperty("error");
    expect(await edit(ticket.id, { [day.id]: 5 })).toHaveProperty("error");
  });

  it("rejects an unknown field and a field of another board", async () => {
    const ticket = ticketOf(await newTicket());
    const error = "A field is no longer on this board.";
    expect(await edit(ticket.id, { nope: "x" })).toEqual({ error });
    expect(await newTicket({ [otherBoardFieldId]: "x" })).toEqual({ error });
  });

  it("refuses to drop a choice that tickets still use, and allows an unused one", async () => {
    const field = await newField({ name: "Stage", choices: ["Idea", "Build", "Ship"] });
    ticketOf(await newTicket({ [field.id]: "Build" }));
    ticketOf(await newTicket({ [field.id]: "Build" }));
    const error = await rejection(
      asUser(() => updateTicketField(deps(), { spaceId, id: field.id, choices: ["Idea", "Ship"] })),
    );
    expect(error).toMatchObject({ kind: "CONFLICT", code: "ticket_field.choice_in_use" });
    expect(error.message).toContain("Build is used by 2 tickets");
    const kept = await asUser(() =>
      updateTicketField(deps(), { spaceId, id: field.id, choices: ["Build", "Ship"] }),
    );
    expect(kept.choices).toEqual(["Build", "Ship"]);
  });

  it("deletes a field's values with the field", async () => {
    const field = await newField({ name: "Temp" });
    const ticket = ticketOf(await newTicket({ [field.id]: "x" }));
    await asUser(() => removeTicketField(deps(), { spaceId, id: field.id }));
    expect((await read(ticket.id)).fields).not.toHaveProperty(field.id);
    expect(await fixtures.ticketFieldValue.count({ where: { fieldId: field.id } })).toBe(0);
  });

  it("tells open boards about a field change without naming a ticket", async () => {
    onTicketChange.mockClear();
    const field = await newField({ name: "Signal" });
    expect(onTicketChange).toHaveBeenCalledWith({
      spaceId,
      boardId: field.boardId,
    });
  });

  it("leaves no ticket without a value when creates race a field becoming required", async () => {
    const field = await newField({ name: "Race" });
    for (let count = 0; count < 3; count++) ticketOf(await newTicket());
    await Promise.all([
      ...Array.from({ length: 8 }, () => newTicket()),
      asUser(() =>
        updateTicketField(deps(), { spaceId, id: field.id, required: true, defaultValue: "none" }),
      ),
    ]);
    expect(await fixtures.ticket.count({ where: { spaceId } })).toBeGreaterThanOrEqual(3);
    expect(
      await fixtures.ticket.count({
        where: { spaceId, fieldValues: { none: { fieldId: field.id } } },
      }),
    ).toBe(0);
  });

  it("lets a bot write, clear and read a ticket's values by field name", async () => {
    await newField({ name: "Team", required: true });
    await newField({ name: "Points", type: "number" });
    const input = { spaceId, userId, botId };
    const created = await asUser(() =>
      createTicketWithFieldNames(deps(), {
        ...input,
        title: "Named",
        fields: { Team: "Core", Points: 2 },
      }),
    );
    if ("error" in created) throw new Error(created.error);
    expect(created.ticket.fields).toEqual({ Team: "Core", Points: 2 });

    const cleared = await asUser(() =>
      updateTicketWithFieldNames(deps(), {
        ...input,
        id: created.ticket.id,
        fields: { Points: null },
      }),
    );
    expect(cleared).toHaveProperty("ticket.fields", { Team: "Core" });
    const listed = await asUser(() => listBoardTickets(deps(), { spaceId }));
    expect(listed).toMatchObject({
      boardFields: [
        { name: "Team", required: true },
        { name: "Points", type: "number" },
      ],
      tickets: [{ fields: { Team: "Core" } }],
    });
    const shown = await asUser(() => getTicket(deps(), { spaceId, ref: created.ticket.id }));
    expect(shown).toMatchObject({ ticket: { fields: { Team: "Core" } } });
  });
});
