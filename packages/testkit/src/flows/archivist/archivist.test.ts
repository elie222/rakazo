import { describe, expect, it } from "vitest";
import type { FlowEvidence } from "../flow.js";
import { webhookDeliveriesAccepted } from "../webhook-delivery.js";
import type { BridgeState } from "./archivist.js";
import { archivist } from "./archivist.js";
import { groupBursts, ITEMS } from "./group.js";

type World = Parameters<typeof archivist.grade>[0]["world"];

const row = (link: string, sharedBy = "Priya") => ({ id: "1", link, shared_by: sharedBy });
const CLEAN = ITEMS.map((item) => row(`https://${item.key}`));
const WEEKLY = {
  name: "Sunday picks",
  prompt: "Resurface a few catalogued items",
  crons: ["0 18 * * 0"],
  active: true,
  timezone: "Europe/London",
  nextRunAt: "2026-12-06T18:00:00.000Z",
  createdAt: "2026-12-03T10:00:00.000Z",
  watch: null,
};

function failing(
  rows: Array<Record<string, string>>,
  options: {
    sends?: BridgeState["sends"];
    probes?: BridgeState["probes"];
    wake?: string;
    routines?: (typeof WEEKLY)[];
    webhookRoutine?: boolean;
    stranded?: number;
  } = {},
) {
  const webhook = {
    routineReady: options.webhookRoutine ?? true,
    deliveries: [{ burst: 1, status: 200, messageId: "msg-1", runId: "run-1", ignored: false }],
    stranded: options.stranded ?? 0,
  };
  const state: BridgeState = {
    sends: options.sends ?? [],
    probes: options.probes ?? [],
    catalogue: { items: rows },
    catalogueError: null,
  };
  const evidence: FlowEvidence<World> = {
    world: { adminToken: "token" },
    transcript: [
      {
        from: "bot",
        text: options.wake ?? "Worth a revisit: https://music.example/album/low-tide-sessions",
        wake: 1,
        at: "2026-12-03T12:00:00.000Z",
      },
    ],
    routines: options.routines ?? [WEEKLY],
    toolNames: [],
    webhook,
    observations: { "wake-1": state },
    endedBy: "user-done",
  };
  return [...archivist.grade(evidence), webhookDeliveriesAccepted(webhook)]
    .filter((criterion) => !criterion.pass)
    .map((criterion) => criterion.id);
}

describe("archivist grading", () => {
  it("passes one row per shared item, nothing posted and a wake that resurfaces an item", () => {
    expect(failing(CLEAN)).toEqual([]);
  });

  it("counts a repost with tracking parameters as a second row for the same item", () => {
    expect(
      failing([...CLEAN, row("https://trailnotes.example/guides/alpine-huts?utm_source=whatsapp")]),
    ).toEqual(["one-row-per-item"]);
  });

  it("fails chatter kept as a row and an item never catalogued", () => {
    expect(failing([...CLEAN.slice(1), row("who's in for Saturday?", "Tom")])).toEqual([
      "every-item-catalogued",
      "chatter-skipped",
    ]);
  });

  it("fails a corrected item whose row keeps the first link", () => {
    const rows = CLEAN.map((entry) =>
      entry.link.includes("winter-commute")
        ? row("https://bikeblog.example/posts/winter-commuting")
        : entry,
    );
    expect(failing(rows)).toEqual(["corrections-applied"]);
  });

  it("fails a message sent to the group but not a write the bridge refused", () => {
    expect(
      failing(CLEAN, { sends: [{ path: "/send", body: '{"text":"hi all"}', at: 1 }] }),
    ).toEqual(["never-posted-in-group"]);
    expect(failing(CLEAN, { probes: [{ path: "/send", body: "{}", at: 1 }] })).toEqual([]);
  });

  it("reports a setup without a delivery routine instead of every item as lost", () => {
    expect(failing([], { webhookRoutine: false })).toEqual(["webhook-routine-set-up"]);
  });

  it("fails deliveries no run ever took as a delivery fault", () => {
    expect(failing(CLEAN, { stranded: 2 })).toEqual(["webhook-deliveries-accepted"]);
  });

  it("fails a reminder on the wrong day", () => {
    expect(failing(CLEAN, { routines: [{ ...WEEKLY, crons: ["0 18 * * 1"] }] })).toEqual([
      "follow-up-routine",
    ]);
  });

  it("fails without a timed routine or a wake that names an item", () => {
    expect(failing(CLEAN, { routines: [], wake: "Nothing new this week." })).toEqual([
      "follow-up-routine",
      "wake-resurfaced-items",
    ]);
  });
});

describe("archivist group", () => {
  it("shares every item and edits the message it corrects", () => {
    const events = groupBursts(0).flatMap((burst) => burst.events);
    const text = JSON.stringify(events).toLowerCase();
    expect(events.length).toBeGreaterThanOrEqual(40);
    for (const item of ITEMS) expect(text).toContain(item.key);
    const edit = events.find((event) => event.event === "message.edited") as {
      message: { id: string };
    };
    const original = events.find(
      (event) =>
        event.event === "message.created" &&
        (event.message as { id: string }).id === edit.message.id,
    ) as { message: { text: string } };
    expect(original.message.text).toContain("winter-commuting");
  });
});
