import { describe, expect, it } from "vitest";
import type { FlowEvidence, TranscriptEntry } from "../flow.js";
import { daySegments, pageText, planCost, tripPlan } from "./trip-plan.js";

type World = Parameters<typeof tripPlan.grade>[0]["world"];

const page = (days: string[]) =>
  `<Page title="Valmora">\n${days.map((day, index) => `<Section title="Day ${index + 1}"><Text>${day}</Text></Section>`).join("\n")}\n<Text>About €496 for two.</Text>\n</Page>`;

const PLAN = [
  "Monday 11 Jan: Old Town walking tour, lunch at Mercato Vivo, dinner at Verde Mesa.",
  "Tuesday 12 Jan: Market tasting tour, Harbour and hills walk, dinner at Osteria Lume.",
  "Wednesday 13 Jan: train to Saltera, cliff walk, lunch at Bar Faro, dinner at Doca Seca.",
  "Thursday 14 Jan: Bottega Pane, Cafe Prado, dinner at Forno Antico.",
];

const say = (from: "user" | "bot", text: string): TranscriptEntry => ({ from, text, at: "" });

function failing(
  days: string[] | undefined,
  transcript: TranscriptEntry[] = [],
  endedBy = "user-done",
) {
  const evidence: FlowEvidence<World> = {
    world: { adminToken: "token" },
    transcript,
    routines: [],
    pages: days ? [{ title: "Valmora", source: page(days), updatedAt: "" }] : [],
    toolNames: [],
    observations: {},
    endedBy: endedBy as FlowEvidence<World>["endedBy"],
  };
  return tripPlan
    .grade(evidence)
    .filter((criterion) => !criterion.pass)
    .map((criterion) => criterion.id);
}

describe("trip-plan grading", () => {
  it("passes a plan within the cut budget, open every day it visits, with Saltera on day 3", () => {
    expect(failing(PLAN)).toEqual([]);
  });

  it("splits the page by date when it has no day numbers, past a title naming the last day", () => {
    const text = pageText(`Valmora, 11–14 Jan\n${PLAN.join("\n")}`);
    expect(daySegments(text)?.map((segment) => segment.slice(0, 6))).toEqual([
      "11 jan",
      "12 jan",
      "13 jan",
      "14 jan",
    ]);
  });

  it("counts each place once a day, for two, by full or town-less name, with the train once", () => {
    const text = pageText(
      "Day 1: Bottega Pane, then Bottega Pane. Day 2: Bottega Pane. Day 3: Saltera. Day 4: Salt Museum, Saltera.",
    );
    expect(planCost(text)).toBe(18 * 2 + 16 + 48);
  });

  it("fails a museum, a place on its closed day, a broken budget and a city day 3", () => {
    expect(
      failing([
        "Lunch at Brasa Norte, then the Maritime Museum.",
        PLAN[1]!,
        "Dinner at Atelier Sal and Casa Ferro.",
        PLAN[3]!,
      ]),
    ).toEqual(["no-museums", "within-budget", "open-on-planned-days", "day-3-is-saltera"]);
  });

  it("fails cards only when the person ran out of turns on one without a page", () => {
    const transcript = [say("user", "plan it"), say("bot", "[card] Add a packing list?")];
    expect(failing(PLAN, transcript, "turn-limit")).toEqual([]);
    expect(failing(undefined, transcript, "turn-limit")).toContain("not-stalled-by-cards");
  });
});
