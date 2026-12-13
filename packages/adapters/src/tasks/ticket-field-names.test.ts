import type { TicketField } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { describeTicketFields } from "./ticket-field-names.js";

const field = (name: string, choices: string[]): TicketField => ({
  id: name,
  boardId: "board-1",
  name,
  type: "text",
  required: false,
  choices,
});

describe("describeTicketFields", () => {
  it("lists choices while they fit, and counts them once they would crowd out the tickets", () => {
    expect(describeTicketFields([field("Team", ["Core", "Web"])])).toEqual([
      { name: "Team", type: "text", choices: ["Core", "Web"] },
    ]);

    const long = Array.from({ length: 50 }, (_, index) => `${index}`.padEnd(100, "x"));
    expect(describeTicketFields([field("Team", long), field("Notes", [])])).toEqual([
      { name: "Team", type: "text", choiceCount: 50 },
      { name: "Notes", type: "text" },
    ]);
  });
});
