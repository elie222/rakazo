import { describe, expect, it } from "vitest";
import type { Ticket, TicketField } from "./board.js";
import { TicketSchema } from "./board.js";
import { groupTicketsIntoLanes, laneFieldChanges, parseTicketLaneFieldIds } from "./board-lanes.js";

function field(
  id: string,
  type: TicketField["type"],
  overrides: Partial<TicketField> = {},
): TicketField {
  return { id, boardId: "board-1", name: id, type, required: false, choices: [], ...overrides };
}

function ticket(id: string, fields: Ticket["fields"]): Ticket {
  return TicketSchema.parse({
    id,
    boardId: "board-1",
    spaceId: "space-1",
    number: 1,
    ref: "RAK-1",
    title: id,
    description: null,
    status: "todo",
    priority: "normal",
    assigneeBotId: null,
    createdByBotId: null,
    createdByUserId: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    completedAt: null,
    fields,
  });
}

const laneIds = (tickets: Ticket[], fields: TicketField[]) =>
  groupTicketsIntoLanes(tickets, fields).map((lane) => lane.tickets.map((item) => item.id));

describe("lane keys", () => {
  it("differ between lanes of different fields that hold the same values", () => {
    const [project, customer] = [field("project", "text"), field("customer", "text")];
    const items = [ticket("a", { project: "X" }), ticket("b", { customer: "X" })];
    const byProject = groupTicketsIntoLanes(items, [project]).map((lane) => lane.key);
    const byCustomer = groupTicketsIntoLanes(items, [customer]).map((lane) => lane.key);
    expect(byProject.filter((key) => byCustomer.includes(key))).toEqual([]);
  });
});

describe("parseTicketLaneFieldIds", () => {
  it("keeps known ids once each, in the order given", () => {
    const fields = [field("a", "text"), field("b", "text")];
    expect(parseTicketLaneFieldIds("b,gone,a,b,", fields)).toEqual(["b", "a"]);
    expect(parseTicketLaneFieldIds(null, fields)).toEqual([]);
  });
});

describe("groupTicketsIntoLanes", () => {
  it("makes one lane per combination, ordered by the first field and then the next, missing last", () => {
    const project = field("project", "text", { choices: ["Apollo", "Zephyr"] });
    const customer = field("customer", "text");
    const lanes = groupTicketsIntoLanes(
      [
        ticket("none", {}),
        ticket("zephyr", { project: "Zephyr", customer: "Acme" }),
        ticket("apollo-globex", { project: "Apollo", customer: "Globex" }),
        ticket("apollo-none", { project: "Apollo" }),
        ticket("apollo-acme", { project: "Apollo", customer: "Acme" }),
        ticket("apollo-acme-2", { project: "Apollo", customer: "Acme" }),
        ticket("no-project", { customer: "Acme" }),
      ],
      [project, customer],
    );
    expect(lanes.map((lane) => lane.values)).toEqual([
      ["Apollo", "Acme"],
      ["Apollo", "Globex"],
      ["Apollo", null],
      ["Zephyr", "Acme"],
      [null, "Acme"],
      [null, null],
    ]);
    expect(lanes[0]?.tickets.map((item) => item.id)).toEqual(["apollo-acme", "apollo-acme-2"]);
  });

  it("sorts text by locale, numbers by size and dates by day", () => {
    const tickets = (name: string, values: (string | number)[]) =>
      values.map((value, index) => ticket(`${name}-${index}`, { [name]: value }));
    expect(laneIds(tickets("t", ["zebra", "Étoile", "apple"]), [field("t", "text")])).toEqual([
      ["t-2"],
      ["t-1"],
      ["t-0"],
    ]);
    expect(laneIds(tickets("n", [10, 9, -2]), [field("n", "number")])).toEqual([
      ["n-2"],
      ["n-1"],
      ["n-0"],
    ]);
    expect(
      laneIds(tickets("d", ["2026-12-01", "2026-02-15", "2025-12-31"]), [field("d", "date")]),
    ).toEqual([["d-2"], ["d-1"], ["d-0"]]);
  });

  it("keeps a value outside the choices after the choices", () => {
    const choice = field("c", "text", { choices: ["Low", "High"] });
    const tickets = [
      ticket("a", { c: "Other" }),
      ticket("b", { c: "High" }),
      ticket("c", { c: "Low" }),
    ];
    expect(laneIds(tickets, [choice])).toEqual([["c"], ["b"], ["a"]]);
  });
});

describe("laneFieldChanges", () => {
  const project = field("project", "text");
  const size = field("size", "number", { required: true });

  it("lists only the values that differ and clears a field for a lane without one", () => {
    const moved = ticket("a", { project: "Apollo", size: 3 });
    expect(laneFieldChanges(moved, [project, size], ["Apollo", 5])).toEqual({ size: 5 });
    expect(laneFieldChanges(moved, [project, size], [null, 3])).toEqual({ project: null });
    expect(laneFieldChanges(moved, [project, size], ["Apollo", 3])).toEqual({});
  });

  it("refuses a lane that has no value for a required field", () => {
    expect(laneFieldChanges(ticket("a", { size: 3 }), [size], [null])).toBeNull();
  });
});
