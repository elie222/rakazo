import type { createDb } from "@rakazo/db";
import { allocateTicketNumber, ensureBoard } from "@rakazo/db";

const TICKET_FIELDS = [
  { name: "Project", type: "text", choices: ["Apollo", "Gemini"] },
  { name: "Customer", type: "text", choices: [] },
  { name: "Due", type: "date", choices: [] },
] as const;

const TICKETS = [
  {
    title: "Draft the launch announcement",
    status: "doing",
    values: { Project: "Apollo", Customer: "Acme", Due: "2027-01-15" },
  },
  {
    title: "Collect customer quotes",
    status: "todo",
    values: { Project: "Apollo", Customer: "Initech" },
  },
  {
    title: "Review pricing page copy",
    status: "review",
    values: { Project: "Gemini", Customer: "Acme" },
  },
  { title: "Publish the changelog", status: "done", values: { Project: "Gemini" } },
] as const;

/** Board cards in several columns with field values, and the board turned on in Labs so it shows. */
export async function ensureTickets(
  prisma: ReturnType<typeof createDb>["prisma"],
  spaceId: string,
  userId: string,
  botIds: string[],
) {
  await prisma.user.update({ where: { id: userId }, data: { labs: ["board"] } });
  const board = await ensureBoard(prisma, spaceId);
  if (await prisma.ticket.count({ where: { boardId: board.id } })) return;
  const fields = new Map<string, { id: string; type: string }>();
  for (const field of TICKET_FIELDS) {
    const created = await prisma.ticketField.create({
      data: { boardId: board.id, spaceId, ...field, choices: [...field.choices] },
    });
    fields.set(field.name, created);
  }
  for (const [index, ticket] of TICKETS.entries()) {
    await prisma.$transaction(async (tx) =>
      tx.ticket.create({
        data: {
          boardId: board.id,
          spaceId,
          number: await allocateTicketNumber(tx, board.id),
          title: ticket.title,
          status: ticket.status,
          assigneeBotId: botIds[index % botIds.length],
          createdByUserId: userId,
          completedAt: ticket.status === "done" ? new Date() : null,
          fieldValues: {
            create: Object.entries(ticket.values).map(([name, value]) => {
              const field = fields.get(name)!;
              return {
                fieldId: field.id,
                spaceId,
                ...(field.type === "date"
                  ? { dateValue: new Date(`${value}T00:00:00.000Z`) }
                  : { textValue: value }),
              };
            }),
          },
        },
      }),
    );
  }
}
