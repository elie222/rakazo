import { describe, expect, it } from "vitest";
import {
  CreateTicketFieldInput,
  CreateTicketInput,
  GetTicketInput,
  isTicketCompletedStatus,
  parseTicketFieldValue,
  parseTicketRef,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  TicketSchema,
  UpdateTicketInput,
} from "./board.js";

describe("parseTicketRef", () => {
  it("matches the prefix case-insensitively and normalizes it", () => {
    expect(parseTicketRef("rak-42")).toEqual({ prefix: "RAK", number: 42 });
    expect(parseTicketRef("  RaK-7  ")).toEqual({ prefix: "RAK", number: 7 });
  });

  it("rejects a reference whose prefix differs from the board", () => {
    expect(parseTicketRef("RAK-42", "RAK")).toEqual({ prefix: "RAK", number: 42 });
    expect(parseTicketRef("rak-42", "RAK")).toEqual({ prefix: "RAK", number: 42 });
    expect(parseTicketRef("ABC-42", "RAK")).toBeNull();
  });

  it("rejects malformed references", () => {
    for (const value of ["RAK", "RAK-", "-42", "RAK 42", "RAK-0", "RAK-007", "42-RAK", ""]) {
      expect(parseTicketRef(value)).toBeNull();
    }
  });

  it("accepts the largest ticket number the database can store", () => {
    expect(parseTicketRef("RAK-2147483647")).toEqual({ prefix: "RAK", number: 2147483647 });
  });

  it.each([
    ["above the database maximum", "2147483648"],
    ["outside JavaScript integer precision", "9007199254740993"],
    ["within the API reference length limit", "9".repeat(115)],
    ["converted to infinity", "9".repeat(400)],
  ])("rejects a ticket number outside the database range: %s", (_label, number) => {
    expect(parseTicketRef(`RAK-${number}`)).toBeNull();
  });
});

describe("ticket contracts", () => {
  const ticket = {
    id: "ticket-1",
    boardId: "board-1",
    spaceId: "space-1",
    number: 1,
    ref: "RAK-1",
    title: "Ship the board",
    description: null,
    status: "todo",
    priority: "normal",
    assigneeBotId: null,
    createdByBotId: null,
    createdByUserId: "user-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    archivedAt: null,
    fields: {},
  };

  it("accepts a ticket document and rejects unknown statuses", () => {
    expect(TicketSchema.parse(ticket).status).toBe("todo");
    expect(TicketSchema.parse({ ...ticket, status: "closed" }).status).toBe("closed");
    expect(() => TicketSchema.parse({ ...ticket, status: "archived" })).toThrow();
  });

  it("orders statuses with closed last and treats done and closed as completed", () => {
    expect(TICKET_STATUSES).toEqual(["todo", "doing", "review", "blocked", "done", "closed"]);
    expect(isTicketCompletedStatus("done")).toBe(true);
    expect(isTicketCompletedStatus("closed")).toBe(true);
    expect(isTicketCompletedStatus("review")).toBe(false);
  });

  it("always creates tickets with a known priority and no caller-chosen status", () => {
    expect(CreateTicketInput.parse({ title: "Ship", assigneeBotId: "bot-1" })).toEqual({
      title: "Ship",
      assigneeBotId: "bot-1",
      priority: "normal",
    });
    expect(
      CreateTicketInput.parse({ title: "Ship", assigneeBotId: "bot-1", priority: "urgent" })
        .priority,
    ).toBe("urgent");
    const withoutStatus = CreateTicketInput.parse({
      title: "Ship",
      assigneeBotId: "bot-1",
      status: "doing",
    } as never);
    expect(withoutStatus).not.toHaveProperty("status");
    expect(() =>
      CreateTicketInput.parse({ title: "Ship", assigneeBotId: "bot-1", priority: "whenever" }),
    ).toThrow();
    expect(TICKET_PRIORITIES).toEqual(["low", "normal", "high", "urgent"]);
  });

  it("requires exactly one of id or ref when fetching", () => {
    expect(GetTicketInput.parse({ ref: "RAK-1" })).toEqual({ ref: "RAK-1" });
    expect(GetTicketInput.parse({ id: "ticket-1" })).toEqual({ id: "ticket-1" });
    expect(() => GetTicketInput.parse({})).toThrow();
    expect(() => GetTicketInput.parse({ id: "ticket-1", ref: "RAK-1" })).toThrow();
  });

  it("requires an owner bot when creating a ticket", () => {
    expect(() => CreateTicketInput.parse({ title: "Ship" })).toThrow();
  });

  it("changes the owner without allowing it to be cleared", () => {
    expect(UpdateTicketInput.parse({ id: "ticket-1", assigneeBotId: "bot-2" }).assigneeBotId).toBe(
      "bot-2",
    );
    expect(() => UpdateTicketInput.parse({ id: "ticket-1", assigneeBotId: null })).toThrow();
  });
});

describe("parseTicketFieldValue", () => {
  const free = { name: "Team", type: "text", choices: [] } as const;
  const date = { name: "Due", type: "date", choices: [] } as const;
  const number = { name: "Points", type: "number", choices: [] } as const;

  it("trims text and rejects empty or over-long text", () => {
    expect(parseTicketFieldValue(free, "  Core ")).toEqual({ value: "Core" });
    expect(parseTicketFieldValue(free, "   ")).toHaveProperty("error");
    expect(parseTicketFieldValue(free, "x".repeat(501))).toHaveProperty("error");
    expect(parseTicketFieldValue(free, 5)).toHaveProperty("error");
  });

  it("limits a text field with choices to them and names them", () => {
    const field = { ...free, choices: ["Core", "Web"] };
    expect(parseTicketFieldValue(field, " Web")).toEqual({ value: "Web" });
    expect(parseTicketFieldValue(field, "Mobile")).toEqual({
      error: "Team must be one of Core, Web.",
    });
  });

  it("accepts finite numbers only", () => {
    expect(parseTicketFieldValue(number, 0)).toEqual({ value: 0 });
    expect(parseTicketFieldValue(number, -2.5)).toEqual({ value: -2.5 });
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, "3"])
      expect(parseTicketFieldValue(number, value)).toHaveProperty("error");
  });

  it.each(["2026-02-30", "2026-13-01", "2026-2-3", "2026-02-03T00:00:00Z", "0000-01-01", 20260203])(
    "rejects %s as a date",
    (value) => {
      expect(parseTicketFieldValue(date, value)).toHaveProperty("error");
    },
  );

  it("accepts a real calendar day including a leap day", () => {
    expect(parseTicketFieldValue(date, "2028-02-29")).toEqual({ value: "2028-02-29" });
    expect(parseTicketFieldValue(date, "2027-02-29")).toHaveProperty("error");
    expect(parseTicketFieldValue(date, "0099-12-31")).toEqual({ value: "0099-12-31" });
  });
});

describe("ticket field inputs", () => {
  it("defaults to optional and allows choices on text fields only", () => {
    expect(CreateTicketFieldInput.parse({ name: " Team ", type: "text" })).toEqual({
      name: "Team",
      type: "text",
      required: false,
    });
    expect(() =>
      CreateTicketFieldInput.parse({ name: "Points", type: "number", choices: ["1"] }),
    ).toThrow();
  });

  it("rejects a NUL byte in a field name", () => {
    expect(() => CreateTicketFieldInput.parse({ name: "Te\u0000am", type: "text" })).toThrow();
  });

  it("rejects duplicate and blank choices", () => {
    expect(() =>
      CreateTicketFieldInput.parse({ name: "Team", type: "text", choices: ["A", "A"] }),
    ).toThrow();
    expect(() =>
      CreateTicketFieldInput.parse({ name: "Team", type: "text", choices: [" "] }),
    ).toThrow();
  });
});
