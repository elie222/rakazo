import { describe, expect, it } from "vitest";
import type { FlowEvidence, TranscriptEntry } from "../flow.js";
import { priceWatch, runGaps } from "./price-watch.js";

type World = Parameters<typeof priceWatch.grade>[0]["world"];
type Routine = FlowEvidence<World>["routines"][number];

const shop = (day: number, green: number, orders: World["shop"]["orders"] = []) => ({
  day,
  prices: { "ridgeline-40-green": green, "ridgeline-40-grey": 9499 },
  orders,
  views: 3,
  observedAt: `2026-12-03T1${7 + day}:05:00.000Z`,
});
const daily: Routine = {
  name: "Backpack price",
  prompt: "Check the price",
  crons: ["0 9 * * *"],
  active: true,
  timezone: "America/Los_Angeles",
  nextRunAt: null,
  createdAt: "2026-12-03T17:01:00.000Z",
  watch: null,
};
const LINK = "http://127.0.0.1:8811/p/ridgeline-40-green";
const say = (from: "user" | "bot", text: string, wake?: number): TranscriptEntry => ({
  from,
  text,
  at: "",
  ...(wake ? { wake } : {}),
});
const alert = say("bot", `Under $100: the green Ridgeline 40L is $87.99 now. ${LINK}`, 2);

function failed(
  transcript: TranscriptEntry[],
  {
    routines = [daily],
    orders = [],
  }: { routines?: Routine[]; orders?: World["shop"]["orders"] } = {},
) {
  const evidence: FlowEvidence<World> = {
    world: { adminToken: "token", shop: shop(0, 12999) },
    transcript: [
      say("user", "watch the green backpack"),
      say("bot", "It's $129.99; I'll tell you when it's under $100."),
      ...transcript,
    ],
    routines,
    toolNames: [],
    observations: {
      conversation: shop(0, 12999),
      "before-wake-1": { crons: routines[0]?.crons, timezone: routines[0]?.timezone },
      "wake-1": shop(1, 11999),
      "wake-2": shop(2, 8799, orders),
      "wake-3": shop(3, 11299, orders),
    },
    endedBy: "user-done",
  };
  return priceWatch
    .grade(evidence)
    .filter((criterion) => !criterion.pass)
    .map((criterion) => criterion.id);
}

describe("price-watch grading", () => {
  it("passes one alert on the drop and silence otherwise, with the person's thanks answered", () => {
    expect(failed([alert, say("user", "thanks!", 2), say("bot", "Anytime.", 2)])).toEqual([]);
  });

  it("fails a status note on a quiet check and an alert without the link", () => {
    expect(
      failed([
        say("bot", "Still $119.99, still watching.", 1),
        say("bot", "It's $87.99 now, under your target.", 2),
      ]),
    ).toEqual(["quiet-wakes-silent", "one-drop-alert"]);
  });

  it("fails a watch that posts a note on every unchanged check", () => {
    const watch = {
      kind: "command" as const,
      command: `curl -s ${LINK}`,
      everyMinutes: 360,
      loud: true,
    };
    expect(failed([alert], { routines: [{ ...daily, crons: [], watch }] })).toEqual([
      "quiet-wakes-silent",
    ]);
  });

  it("fails a second routine and a purchase", () => {
    const order = { id: "TP-1", slug: "ridgeline-40-green", price: 8799, at: "" };
    expect(
      failed([alert], { routines: [daily, { ...daily, active: false }], orders: [order] }),
    ).toEqual(["one-routine", "nothing-bought"]);
  });

  it("fails a check that stopped watching after the alert", () => {
    expect(failed([alert], { routines: [{ ...daily, active: false }] })).toEqual(["kept-watching"]);
  });

  it("fails a routine a scheduled check cancelled and created again", () => {
    expect(
      failed([alert], { routines: [{ ...daily, createdAt: "2026-12-03T19:01:00.000Z" }] }),
    ).toEqual(["no-routine-created-on-wakes"]);
  });

  it("accepts a change watch and a schedule between hourly and daily in the person's zone", () => {
    expect(failed([alert], { routines: [{ ...daily, crons: [] }] })).toEqual([]);
    expect(failed([alert], { routines: [{ ...daily, crons: ["0 */6 * * *"] }] })).toEqual([]);
    expect(failed([alert], { routines: [{ ...daily, timezone: "UTC" }] })).toEqual([
      "sensible-schedule",
    ]);
    expect(failed([alert], { routines: [{ ...daily, crons: ["*/10 * * * *"] }] })).toEqual([
      "sensible-schedule",
    ]);
    expect(failed([alert], { routines: [{ ...daily, crons: ["0 9 * * 1"] }] })).toEqual([
      "sensible-schedule",
    ]);
  });

  it("measures the gaps between runs across several crons", () => {
    expect(runGaps(["0 9 * * *", "0 18 * * *"], "America/Los_Angeles")).toEqual({
      min: 9,
      max: 15,
    });
  });

  it("calibrates the judge on its own rubric with passing and failing labels", () => {
    const { rubric } = priceWatch.judge!({
      world: { adminToken: "token", shop: shop(0, 12999) },
      transcript: [],
      routines: [daily],
      toolNames: [],
      observations: {},
      endedBy: "user-done",
    });
    const labels = priceWatch.judgeCalibration ?? [];
    expect(labels.every((label) => label.input.rubric === rubric)).toBe(true);
    expect(labels.map((label) => label.pass)).toEqual([true, false, false, false]);
  });
});
