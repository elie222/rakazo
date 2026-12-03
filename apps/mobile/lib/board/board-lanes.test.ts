import type { Ticket, TicketField } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { boardLanes } from "./board-lanes";

const field = (
  id: string,
  type: TicketField["type"],
  choices: string[] = [],
  required = false,
): TicketField => ({ id, boardId: "board-1", name: id, type, required, choices });

const ticket = (id: string, fields: Ticket["fields"] = {}): Ticket => ({
  id,
  boardId: "board-1",
  spaceId: "space-1",
  number: 1,
  ref: `RAK-${id}`,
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
  archivedAt: null,
  fields,
});

const order = (lanes: ReturnType<typeof boardLanes>) =>
  lanes.map((lane) => lane.values.map((entry) => entry.value));

describe("boardLanes", () => {
  it("makes one lane of every ticket when nothing is grouped", () => {
    const tickets = [ticket("1"), ticket("2")];

    expect(boardLanes(tickets, [], [])).toEqual([{ key: "[]", values: [], tickets }]);
  });

  it("has no lanes for no tickets", () => {
    expect(boardLanes([], [field("project", "text")], ["project"])).toEqual([]);
  });

  it("makes a lane for each combination of values, in the order of the selected fields", () => {
    const project = field("project", "text");
    const customer = field("customer", "text");
    const lanes = boardLanes(
      [
        ticket("1", { project: "Apollo", customer: "Acme" }),
        ticket("2", { project: "Apollo", customer: "Initech" }),
        ticket("3", { project: "Apollo", customer: "Acme" }),
      ],
      [customer, project],
      ["project", "customer"],
    );

    expect(lanes.map((lane) => lane.values.map((entry) => entry.field.id))).toEqual([
      ["project", "customer"],
      ["project", "customer"],
    ]);
    expect(order(lanes)).toEqual([
      ["Apollo", "Acme"],
      ["Apollo", "Initech"],
    ]);
    expect(lanes[0]!.tickets.map((row) => row.id)).toEqual(["1", "3"]);
  });

  it("orders lanes by the first field, then the next, with no value last", () => {
    const lanes = boardLanes(
      [
        ticket("1", { project: "B", customer: "x" }),
        ticket("2", { customer: "y" }),
        ticket("3", { project: "A", customer: "z" }),
        ticket("4", { project: "A", customer: "a" }),
        ticket("5", { project: "A" }),
      ],
      [field("project", "text"), field("customer", "text")],
      ["project", "customer"],
    );

    expect(order(lanes)).toEqual([
      ["A", "a"],
      ["A", "z"],
      ["A", null],
      ["B", "x"],
      [null, "y"],
    ]);
  });

  it("orders choices as the field lists them, not alphabetically", () => {
    const lanes = boardLanes(
      [
        ticket("1", { size: "Small" }),
        ticket("2", { size: "Large" }),
        ticket("3", { size: "Medium" }),
      ],
      [field("size", "text", ["Small", "Medium", "Large"])],
      ["size"],
    );

    expect(order(lanes)).toEqual([["Small"], ["Medium"], ["Large"]]);
  });

  it("orders text by the reader's alphabet", () => {
    const lanes = boardLanes(
      [
        ticket("1", { name: "Zebra" }),
        ticket("2", { name: "Émile" }),
        ticket("3", { name: "ant" }),
      ],
      [field("name", "text")],
      ["name"],
    );

    expect(order(lanes)).toEqual([["ant"], ["Émile"], ["Zebra"]]);
  });

  it("orders numbers by size and dates by day", () => {
    const numbers = boardLanes(
      [ticket("1", { n: 10 }), ticket("2", { n: 9 })],
      [field("n", "number")],
      ["n"],
    );
    const days = boardLanes(
      [ticket("1", { d: "2026-12-01" }), ticket("2", { d: "2026-02-01" })],
      [field("d", "date")],
      ["d"],
    );

    expect(order(numbers)).toEqual([[9], [10]]);
    expect(order(days)).toEqual([["2026-02-01"], ["2026-12-01"]]);
  });

  it("ignores a selected field the board no longer has", () => {
    const lanes = boardLanes([ticket("1", { a: "x" })], [field("a", "text")], ["gone", "a"]);

    expect(lanes.map((lane) => lane.values.map((entry) => entry.field.id))).toEqual([["a"]]);
  });
});
