import { describe, expect, it } from "vitest";
import {
  CreateTicketFieldInput,
  GetTicketInput,
  isTicketCompletedStatus,
  parseTicketFieldValue,
  parseTicketRef,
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
  it("treats done and closed as completed", () => {
    expect(isTicketCompletedStatus("done")).toBe(true);
    expect(isTicketCompletedStatus("closed")).toBe(true);
    expect(isTicketCompletedStatus("review")).toBe(false);
  });

  it("requires exactly one of id or ref when fetching", () => {
    expect(GetTicketInput.parse({ ref: "RAK-1" })).toEqual({ ref: "RAK-1" });
    expect(GetTicketInput.parse({ id: "ticket-1" })).toEqual({ id: "ticket-1" });
    expect(() => GetTicketInput.parse({})).toThrow();
    expect(() => GetTicketInput.parse({ id: "ticket-1", ref: "RAK-1" })).toThrow();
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

  it("rejects duplicate, blank and multiline choices", () => {
    expect(() =>
      CreateTicketFieldInput.parse({ name: "Team", type: "text", choices: ["A", "A"] }),
    ).toThrow();
    expect(() =>
      CreateTicketFieldInput.parse({ name: "Team", type: "text", choices: [" "] }),
    ).toThrow();
    expect(() =>
      CreateTicketFieldInput.parse({ name: "Team", type: "text", choices: ["Core\nWeb"] }),
    ).toThrow();
  });
});
