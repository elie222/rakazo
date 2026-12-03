import type { Ticket, TicketField, TicketStatus } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { boardSections, ticketFieldSummary, ticketStatusLabel } from "./board";

const ticket = (id: string, status: TicketStatus, fields: Ticket["fields"] = {}): Ticket => ({
  id,
  boardId: "board-1",
  spaceId: "space-1",
  number: Number(id.replace(/\D/g, "")) || 1,
  ref: `RAK-${id}`,
  title: id,
  description: null,
  status,
  priority: "normal",
  assigneeBotId: null,
  createdByBotId: null,
  createdByUserId: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  completedAt: null,
  archivedAt: null,
  fields,
});

const field = (id: string, name: string, type: TicketField["type"]): TicketField => ({
  id,
  boardId: "board-1",
  name,
  type,
  required: false,
  choices: [],
});
const project = field("project", "Project", "text");
const customer = field("customer", "Customer", "text");
const due = field("due", "Due", "date");

describe("boardSections", () => {
  it("keeps the board's column order and drops empty columns", () => {
    const sections = boardSections([ticket("1", "done"), ticket("2", "todo")]);

    expect(sections.map((section) => [section.title, section.showStatus])).toEqual([
      ["To do", false],
      ["Done", false],
    ]);
    expect(sections[0]!.tickets.map((row) => row.id)).toEqual(["2"]);
  });

  it("keeps the order the list arrived in inside a column", () => {
    const sections = boardSections([ticket("1", "doing"), ticket("2", "doing")]);

    expect(sections[0]!.tickets.map((row) => row.id)).toEqual(["1", "2"]);
  });

  it("has no sections for an empty board", () => {
    expect(boardSections([])).toEqual([]);
  });

  it("makes a section per lane, titled by its values, with each ticket's status shown", () => {
    const sections = boardSections(
      [
        ticket("1", "done", { project: "Apollo", customer: "Acme" }),
        ticket("2", "todo", { project: "Apollo", customer: "Acme" }),
        ticket("3", "todo", { project: "Apollo" }),
        ticket("4", "todo"),
      ],
      { fields: [project, customer], groupBy: ["project", "customer"], locale: "en-US" },
    );

    expect(sections.map((section) => [section.title, section.showStatus])).toEqual([
      ["Apollo · Acme", true],
      ["Apollo · No Customer", true],
      ["No Project · No Customer", true],
    ]);
    expect(sections[0]!.tickets.map((row) => row.id)).toEqual(["2", "1"]);
  });

  it("groups by status when the selected fields are gone", () => {
    const sections = boardSections([ticket("1", "todo")], {
      fields: [project],
      groupBy: ["gone"],
      locale: "en-US",
    });

    expect(sections.map((section) => section.title)).toEqual(["To do"]);
  });

  it("titles a date lane in the reader's format", () => {
    const sections = boardSections([ticket("1", "todo", { due: "2026-06-03" })], {
      fields: [due],
      groupBy: ["due"],
      locale: "en-US",
    });

    expect(sections[0]!.title).toBe("Jun 3, 2026");
  });
});

describe("ticketFieldSummary", () => {
  const row = ticket("1", "todo", { project: "Apollo", due: "2026-06-03" });

  it("names the values the ticket has, in field order", () => {
    expect(ticketFieldSummary(row, [due, customer, project], "en-US")).toBe(
      "Due: Jun 3, 2026 · Project: Apollo",
    );
  });

  it("is empty when the ticket has none of the fields", () => {
    expect(ticketFieldSummary(row, [customer], "en-US")).toBe("");
  });
});

describe("ticketStatusLabel", () => {
  it("names every status the way the board does", () => {
    expect(ticketStatusLabel("todo")).toBe("To do");
    expect(ticketStatusLabel("doing")).toBe("In progress");
    expect(ticketStatusLabel("review")).toBe("In review");
    expect(ticketStatusLabel("blocked")).toBe("Blocked");
    expect(ticketStatusLabel("done")).toBe("Done");
    expect(ticketStatusLabel("closed")).toBe("Won't do");
  });
});
