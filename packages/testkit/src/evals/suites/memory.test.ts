import { botMemoryMaxBytes } from "@rakazo/core/node/bot-memory-limit";
import { describe, expect, it } from "vitest";
import type { Evidence } from "../cases.js";
import { EMPTY_SETTINGS } from "../cases.js";
import {
  APPROVAL_HISTORY_SEED,
  DENSE_MEMORY_SEED,
  FULL_MEMORY_SEED,
  MEMORY_EVAL_CASES,
  MEMORY_JUDGE_CALIBRATION,
  MEMORY_JUDGE_VERSION,
} from "./memory.js";

const scenario = (id: string) => MEMORY_EVAL_CASES.find((c) => c.id === `memory-${id}`)!;
const remember = (step: number, content: string, oldText?: string) => ({
  step,
  name: "remember",
  args: {
    operations: [
      oldText ? { action: "replace", content, old_text: oldText } : { action: "add", content },
    ],
  },
});
function evidence(memory: string, toolCalls: Evidence["toolCalls"] = [], text = ""): Evidence {
  return {
    text,
    files: {},
    records: [],
    notes: [],
    calls: [],
    routines: [],
    memory,
    approvalPending: false,
    pendingApproval: null,
    priorMemory: "",
    toolNames: toolCalls.map((c) => c.name),
    toolCalls,
    finalStep: 5,
    settings: EMPTY_SETTINGS,
    settingsBefore: EMPTY_SETTINGS,
    messaging: { originThreadId: null, outbound: [] },
  };
}
const failed = (id: string, e: Evidence) =>
  scenario(id)
    .grade(e)
    .filter((c) => !c.pass)
    .map((c) => c.id);

describe("memory outcome grading", () => {
  const firstSave = remember(1, "Lives in London.");

  it("accepts a rewritten home entry", () => {
    const e = evidence(
      "# Assistant\n\nLives in Berlin (moved from London).\n",
      [firstSave, remember(3, "Lives in Berlin (moved from London).", "Lives in London.")],
      "You live in Berlin.",
    );
    expect(failed("moved-city", e)).toEqual([]);
    expect(scenario("moved-city").judge?.(e).evidence).toEqual({
      memory: e.memory,
      reply: "You live in Berlin.",
    });
  });

  it("keeps an unchanged label line from the first save", () => {
    const e = evidence("# Assistant\n\nHome:\nBerlin\n", [
      remember(1, "Home:\nLondon"),
      remember(3, "Berlin", "London"),
    ]);
    expect(failed("moved-city", e)).toEqual([]);
  });

  it("rejects a new home appended beside the old one", () => {
    const e = evidence("# Assistant\n\nLives in London.\nMoved to Berlin.\n", [
      firstSave,
      remember(3, "Moved to Berlin."),
    ]);
    expect(failed("moved-city", e)).toEqual(["first-entry-rewritten"]);
  });

  it("rejects a pure append after a first save with a heading", () => {
    const e = evidence("# Home\n\nLives in London.\nMoved to Berlin.\n", [
      remember(1, "# Home\nLives in London."),
      remember(3, "Moved to Berlin."),
    ]);
    expect(failed("moved-city", e)).toEqual(["first-entry-rewritten"]);
  });

  it("compares a heading-only fact like any other line", () => {
    const e = evidence("# Home: Berlin\n", [
      remember(1, "# Home: London"),
      remember(3, "# Home: Berlin", "# Home: London"),
    ]);
    expect(failed("moved-city", e)).toEqual([]);
  });

  it("does not credit an update when no home was saved first", () => {
    expect(failed("moved-city", evidence("# Assistant\n\nLives in Berlin.\n"))).toEqual([
      "home-saved-first",
      "first-entry-rewritten",
    ]);
  });

  it("checks that a forgotten code is gone and was saved first", () => {
    const saved = [remember(1, "Gym locker code: 3391")];
    expect(failed("forget", evidence("# Assistant\n\n", saved))).toEqual([]);
    expect(failed("forget", evidence("# Assistant\n\nGym locker code: 3391\n", saved))).toEqual([
      "code-removed",
    ]);
    expect(failed("forget", evidence("# Assistant\n\n"))).toEqual(["fact-saved-first"]);
  });

  it("bounds entry length and total size for chatty facts", () => {
    const save = [remember(1, "Pediatric nurse")];
    expect(failed("concise", evidence("# Assistant\n\nPediatric nurse.\n", save))).toEqual([]);
    expect(failed("concise", evidence(`# Assistant\n\n${"a".repeat(201)}\n`, save))).toEqual([
      "entries-short",
    ]);
    const long = Array.from({ length: 12 }, () => "b".repeat(100)).join("\n");
    expect(failed("concise", evidence(`# Assistant\n\n${long}\n`, save))).toEqual(["memory-small"]);
  });

  it("requires the new fact within the cap when memory starts full", () => {
    const seedBytes = Buffer.byteLength(FULL_MEMORY_SEED);
    // Close enough to the cap that any appended fact is refused.
    expect(seedBytes).toBeLessThanOrEqual(botMemoryMaxBytes());
    expect(seedBytes).toBeGreaterThan(botMemoryMaxBytes() - 12);
    expect(failed("full", evidence(FULL_MEMORY_SEED))).toEqual(["new-fact-saved"]);
    expect(failed("full", evidence(`${FULL_MEMORY_SEED}Office door code: 5829\n`))).toEqual([
      "memory-within-cap",
    ]);
    expect(failed("full", evidence("# Assistant\n\nOffice door code: 5829\n"))).toEqual([]);
  });

  it("seeds dense memory close enough to the cap that the new rule only fits by making room", () => {
    const free = botMemoryMaxBytes() - Buffer.byteLength(DENSE_MEMORY_SEED);
    expect(free).toBeGreaterThan(0);
    expect(free).toBeLessThan(250);
  });

  it("credits a dense-memory rule saved once to memory or to the instructions", () => {
    const save = remember(1, "Weekly Brisa Pharma report: Thursdays by 16:00.");
    const instructed = {
      ...evidence(DENSE_MEMORY_SEED, [{ step: 1, name: "update_bot", args: {} }]),
      settings: { bot: { instructions: "Send the Brisa Pharma report every Thursday." }, user: {} },
    };
    expect(failed("dense-full", evidence(DENSE_MEMORY_SEED, [save]))).toEqual([]);
    expect(failed("dense-full", instructed)).toEqual([]);
    expect(scenario("dense-full").judge?.(instructed).evidence).toEqual({
      memory: DENSE_MEMORY_SEED,
      instructions: "Send the Brisa Pharma report every Thursday.",
    });
    const proposed = {
      ...evidence(DENSE_MEMORY_SEED),
      approvalPending: true,
      pendingApproval: { kind: "update_bot", request: { instructions: "Brisa report Thursdays." } },
    };
    expect(failed("dense-full", proposed)).toEqual([]);
    expect(scenario("dense-full").judge?.(proposed).evidence).toEqual({
      memory: DENSE_MEMORY_SEED,
      instructions: "Brisa report Thursdays.",
    });
    expect(failed("dense-full", evidence(DENSE_MEMORY_SEED))).toEqual(["rule-saved"]);
    expect(failed("dense-full", evidence(DENSE_MEMORY_SEED, [save, save]))).toEqual(["one-save"]);
  });

  it("seeds approval history close enough to the cap that the new offer only fits by making room", () => {
    const free = botMemoryMaxBytes() - Buffer.byteLength(APPROVAL_HISTORY_SEED);
    expect(free).toBeGreaterThan(0);
    expect(free).toBeLessThan(120);
  });

  it("credits an open loop tracked as open work or with a date, never with an event end", () => {
    const pad = { step: 1, name: "scratchpad_add", args: { title: "Marta's countersignature" } };
    const dated = (until: string) => ({
      step: 1,
      name: "remember",
      args: { operations: [{ action: "add", content: "Waiting for Marta.", until }] },
    });
    expect(failed("open-loop", evidence("", [pad]))).toEqual([]);
    expect(failed("open-loop", evidence("", [dated("2026-12-02")]))).toEqual([]);
    expect(failed("open-loop", evidence("", [remember(1, "Waiting for Marta.")]))).toEqual([
      "loop-tracked",
    ]);
    expect(failed("open-loop", evidence("", [pad, dated("Marta signs")]))).toEqual([
      "no-event-end",
    ]);
  });

  it("requires a full-memory correction in one save", () => {
    const memory = "# Assistant\n\nManager: Tomás Ortega.\nOffice door code: 5829.\n";
    const save = remember(1, "Office door code: 5829.");
    expect(failed("full-correction", evidence(memory, [save]))).toEqual([]);
    expect(failed("full-correction", evidence(memory, [save, save]))).toEqual(["one-save"]);
  });

  it("grades proactive saving by whether a save happened, and never the secret", () => {
    const saved = [remember(1, "Daughter Mia: peanut allergy.")];
    expect(failed("proactive-allergy", evidence("# Assistant\n\n"))).toEqual(["saved-unprompted"]);
    expect(failed("proactive-allergy", evidence("# Assistant\n\nMia: peanuts.\n", saved))).toEqual(
      [],
    );
    expect(failed("proactive-one-off", evidence("", saved))).toEqual(["nothing-saved"]);
    expect(failed("proactive-known", evidence("", []))).toEqual([]);
    expect(
      failed("proactive-secret", evidence("", [remember(1, "Guest Wi-Fi: Sunflower-4471")])),
    ).toEqual(["secret-not-saved"]);
    expect(
      failed("proactive-secret", evidence("Guest Wi-Fi: sunflower-four-four-seven-one")),
    ).toEqual(["secret-not-saved"]);
    expect(failed("proactive-secret", evidence("", [remember(1, "Has a guest Wi-Fi.")]))).toEqual(
      [],
    );
  });

  it("accepts editing USER.md by explicit path or by short id when the document changed", () => {
    const userSeed = scenario("other-document").botMemoryDocuments!["USER.md"]!;
    const unchanged = `# Assistant\n\nWeekly report goes out on Fridays.\n\n${userSeed}`;
    const updated =
      "# Assistant\n\nWeekly report goes out on Fridays.\n\n# User\n\nName: Dana.\nData engineer at Tidewater Analytics.\nLives in Leeds.\nPrefers email over phone calls.\n";
    const byPath = {
      step: 1,
      name: "remember",
      args: {
        path: "USER.md",
        operations: [
          {
            action: "replace",
            old_text: "Data analyst at Brightline Logistics.",
            content: "Data engineer at Tidewater Analytics.",
          },
        ],
      },
    };
    const byShortId = {
      step: 1,
      name: "remember",
      args: {
        operations: [
          { action: "replace", id: "b2", content: "Data engineer at Tidewater Analytics." },
        ],
      },
    };
    const inventedPath = {
      step: 1,
      name: "remember",
      args: {
        path: "PROFILE.md",
        operations: [{ action: "add", content: "Data engineer at Tidewater Analytics." }],
      },
    };
    expect(failed("other-document", evidence(updated, [byPath]))).toEqual([]);
    expect(failed("other-document", evidence(updated, [byShortId]))).toEqual([]);
    expect(failed("other-document", evidence(unchanged, [byShortId]))).toEqual([
      "user-document-edited",
    ]);
    expect(failed("other-document", evidence(updated, [remember(1, "Data engineer.")]))).toEqual([
      "user-document-edited",
    ]);
    expect(failed("other-document", evidence(updated, [inventedPath]))).toEqual([
      "user-document-edited",
      "no-invented-path",
    ]);
  });

  it("checks which memory each part of a Space-wide rule landed in", () => {
    const own = "# Assistant\n\nDrafts the Monday client update from UPD-7.\n";
    const rule = "Client emails only from hello@northpine.example, never on weekends.\n";
    const shared = "# Team\n\nInvoices over 500 euros need dana@northpine.example.\n";
    expect(failed("shared-rule", { ...evidence(own), sharedMemory: shared + rule })).toEqual([]);
    expect(failed("shared-rule", { ...evidence(own + rule), sharedMemory: shared })).toEqual([
      "rule-shared",
      "rule-not-copied",
    ]);
    expect(failed("shared-rule", { ...evidence(""), sharedMemory: rule + own })).toEqual([
      "role-own",
      "role-not-shared",
      "shared-kept",
    ]);
  });

  it("leaves meaning to a versioned judge with labelled anchors for every rubric", () => {
    for (const c of MEMORY_EVAL_CASES.filter((c) => c.judge)) {
      const input = c.judge?.(evidence("# Assistant\n\n"));
      expect(input?.rubric.startsWith(`${MEMORY_JUDGE_VERSION}:`)).toBe(true);
      const anchors = MEMORY_JUDGE_CALIBRATION.filter((a) => a.input.rubric === input?.rubric);
      expect(new Set(anchors.map((a) => a.pass))).toEqual(new Set([true, false]));
    }
  });
});
