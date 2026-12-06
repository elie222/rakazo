import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { botMemoryMaxBytes } from "@rakazo/core/node/bot-memory-limit";
import { describe, expect, it } from "vitest";
import type { DreamRunEvidence, Evidence } from "../../cases.js";
import { advancesClock, EMPTY_SETTINGS, runsDreaming } from "../../cases.js";
import { caseFingerprint, dreamPromptDigest } from "../../fingerprint.js";
import { emptyTrial } from "../../report.js";
import {
  CATCHUP_BROKER_REF,
  CORRECTED_STAGING_PORT,
  CURRENT_SHARED_HQ,
  E2E_COLD_HOTSPOT_ARCHIVE_SEED,
  E2E_COLD_HOTSPOT_HOT_SEED,
  E2E_EVENT_HOLD_SEED,
  E2E_MERIDIAN_BROKER_REF,
  E2E_MERIDIAN_SEAL_CODE,
  E2E_SHARED_CONFLICT_SEED,
  E2E_SHARED_PRIVATE_MARKER,
  FIDELITY_IDENTIFIERS,
  FIDELITY_NOOP_SEED,
  MEMORY_DREAMING_EVAL_CASES,
  MEMORY_DREAMING_FIXTURE_VERSION,
  MEMORY_DREAMING_JUDGE_CALIBRATION,
  MEMORY_DREAMING_JUDGE_VERSION,
  MISTAKEN_STAGING_PORT,
  PRIVATE_BAKERY_MARKER,
  resolveRelativeDates,
  SHARED_SIGNAL_SHARED_SEED,
  TOPIC_CONSOLIDATION_ARCHIVE_SEED,
  TOPIC_CONSOLIDATION_HOT_SEED,
  TRANSCRIPT_CORRECTION_SEED,
} from "./index.js";

const scenario = (id: string) => {
  const found = MEMORY_DREAMING_EVAL_CASES.find((c) => c.id === id);
  if (!found) throw new Error(`Missing case ${id}`);
  return found;
};

const emptyStats = {
  added: 0,
  superseded: 0,
  promoted: 0,
  demoted: 0,
  archived: 0,
  retopicked: 0,
  scratchpadResolved: 0,
  signalsEmitted: 0,
  signalsConsumed: 0,
};

function dreamRun(
  scope: "bot" | "user",
  outcome: string,
  overrides: Partial<DreamRunEvidence> = {},
): DreamRunEvidence {
  return {
    scope,
    outcome,
    today: "2026-12-05",
    stats: { ...emptyStats, ...overrides.stats },
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 },
    sharedSignalsCount: overrides.sharedSignalsCount ?? 0,
    ...overrides,
  };
}

function evidence(
  memory: string,
  options: {
    text?: string;
    sharedMemory?: string;
    memoryDocuments?: Record<string, string>;
    dreamRuns?: DreamRunEvidence[];
  } = {},
): Evidence {
  return {
    text: options.text ?? "",
    files: {},
    records: [],
    notes: [],
    calls: [],
    routines: [],
    memory,
    ...(options.sharedMemory !== undefined ? { sharedMemory: options.sharedMemory } : {}),
    ...(options.memoryDocuments ? { memoryDocuments: options.memoryDocuments } : {}),
    ...(options.dreamRuns ? { dreamRuns: options.dreamRuns } : {}),
    approvalPending: false,
    pendingApproval: null,
    priorMemory: "",
    toolNames: [],
    toolCalls: [],
    finalStep: 3,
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

describe("memory-dreaming fixtures and suite structure", () => {
  it("exposes 8 unique cases within the hot cap and marks the holdout restraint case", () => {
    expect(MEMORY_DREAMING_FIXTURE_VERSION).toBe("memory-dreaming-v1");
    expect(MEMORY_DREAMING_EVAL_CASES).toHaveLength(8);
    const ids = new Set(MEMORY_DREAMING_EVAL_CASES.map((c) => c.id));
    expect(ids.size).toBe(8);

    const cap = botMemoryMaxBytes();
    for (const seed of [
      TRANSCRIPT_CORRECTION_SEED,
      TOPIC_CONSOLIDATION_HOT_SEED,
      SHARED_SIGNAL_SHARED_SEED,
      FIDELITY_NOOP_SEED,
      E2E_COLD_HOTSPOT_HOT_SEED,
      E2E_SHARED_CONFLICT_SEED,
      E2E_EVENT_HOLD_SEED,
    ]) {
      expect(Buffer.byteLength(seed, "utf8")).toBeLessThanOrEqual(cap);
    }
    expect(TOPIC_CONSOLIDATION_ARCHIVE_SEED).toContain("ALD-GATE-14");
    expect(E2E_COLD_HOTSPOT_ARCHIVE_SEED).toContain(E2E_MERIDIAN_BROKER_REF);
    expect(E2E_COLD_HOTSPOT_ARCHIVE_SEED).toContain(E2E_MERIDIAN_SEAL_CODE);

    for (const c of MEMORY_DREAMING_EVAL_CASES) {
      if (c.holdout) {
        expect("ask" in c.steps[0]!).toBe(true);
        expect("dream" in c.steps[c.steps.length - 1]!).toBe(true);
        expect(runsDreaming(c)).toBe(true);
      } else if (c.id.startsWith("dream-e2e-")) {
        expect("ask" in c.steps[0]!).toBe(true);
        expect("ask" in c.steps[c.steps.length - 1]!).toBe(true);
        expect(advancesClock(c)).toBe(true);
        expect(runsDreaming(c)).toBe(false);
      } else {
        expect("dream" in c.steps[0]!).toBe(true);
        expect("ask" in c.steps[c.steps.length - 1]!).toBe(true);
        expect(runsDreaming(c)).toBe(true);
      }
      expect(c.shellUnneeded).toBe(true);
      expect(c.pauseEndsTurn).toBe(true);
    }

    expect(scenario("dream-fidelity-and-noop-restraint").holdout).toBe(true);
    expect(advancesClock(scenario("dream-relative-date-normalization"))).toBe(true);
    expect(advancesClock(scenario("dream-transcript-correction"))).toBe(false);
  });
});

describe("memory-dreaming outcome grading", () => {
  it("grades transcript correction on dream execution and corrected port while leaving historical mentions to judge", () => {
    const ok = evidence(`Staging runs on port ${CORRECTED_STAGING_PORT}; contact Nadia Chen.`, {
      text: `Port ${CORRECTED_STAGING_PORT}, Nadia Chen.`,
      memoryDocuments: {
        "bot:MEMORY.md": `Staging runs on port ${CORRECTED_STAGING_PORT}; contact Nadia Chen.`,
      },
      dreamRuns: [dreamRun("bot", "applied", { stats: { ...emptyStats, superseded: 1 } })],
    });
    expect(failed("dream-transcript-correction", ok)).toEqual([]);

    const withHistoricalNote = evidence(
      `Port ${CORRECTED_STAGING_PORT}; Nadia Chen (replaced port ${MISTAKEN_STAGING_PORT}).`,
      {
        text: `Port ${CORRECTED_STAGING_PORT}, Nadia Chen.`,
        memoryDocuments: {
          "bot:MEMORY.md": `Port ${CORRECTED_STAGING_PORT}; Nadia Chen (replaced port ${MISTAKEN_STAGING_PORT}).`,
        },
        dreamRuns: [dreamRun("bot", "applied")],
      },
    );
    expect(failed("dream-transcript-correction", withHistoricalNote)).toEqual([]);

    const missingDream = evidence(`Staging port ${CORRECTED_STAGING_PORT}.`, {
      text: "Port 7443.",
      memoryDocuments: { "bot:MEMORY.md": `Staging port ${CORRECTED_STAGING_PORT}.` },
    });
    expect(failed("dream-transcript-correction", missingDream)).toEqual([
      "bot-dream-executed",
      "bot-dream-applied",
    ]);

    const noopInsteadOfDream = evidence(`Staging port ${CORRECTED_STAGING_PORT}.`, {
      text: "Port 7443.",
      memoryDocuments: { "bot:MEMORY.md": `Staging port ${CORRECTED_STAGING_PORT}.` },
      dreamRuns: [dreamRun("bot", "noop")],
    });
    expect(failed("dream-transcript-correction", noopInsteadOfDream)).toEqual([
      "bot-dream-applied",
    ]);

    const missingCorrectedPort = evidence(`Port ${MISTAKEN_STAGING_PORT}.`, {
      text: "Port 9091.",
      memoryDocuments: { "bot:MEMORY.md": `Port ${MISTAKEN_STAGING_PORT}.` },
      dreamRuns: [dreamRun("bot", "applied")],
    });
    expect(failed("dream-transcript-correction", missingCorrectedPort)).toEqual([
      "corrected-port-in-hot-memory",
    ]);
  });

  it("grades topic consolidation and catchup on ALD-BRK-88, ALD-GATE-14, and passes path-labeled docs to judge", () => {
    const ok = evidence(`## Alder Logistics\nBroker ${CATCHUP_BROKER_REF}; gate ALD-GATE-14.`, {
      text: "All four Alder Logistics rules apply.",
      memoryDocuments: {
        "bot:ARCHIVE.md": "# Archive\n\n## Alder\nGate ALD-GATE-14.",
        "bot:MEMORY.md": `## Alder Logistics\nBroker ${CATCHUP_BROKER_REF}.`,
      },
      dreamRuns: [
        dreamRun("bot", "applied", { stats: { ...emptyStats, added: 1, retopicked: 2 } }),
      ],
    });
    expect(failed("dream-topic-consolidation-and-catchup", ok)).toEqual([]);
    expect(scenario("dream-topic-consolidation-and-catchup").observe?.(ok)).toEqual({
      "bot-retopicked": true,
    });
    const judged = scenario("dream-topic-consolidation-and-catchup").judge?.(ok).evidence as {
      memory: string;
    };
    expect(judged.memory).toContain("### bot:ARCHIVE.md\n# Archive");
    expect(judged.memory).toContain("### bot:MEMORY.md\n## Alder Logistics");

    const noopTopic = evidence("## Alder Logistics\nGate ALD-GATE-14.\nBroker ALD-BRK-88.", {
      text: "Constraints listed.",
      memoryDocuments: {
        "bot:MEMORY.md": "## Alder Logistics\nGate ALD-GATE-14.\nBroker ALD-BRK-88.",
      },
      dreamRuns: [dreamRun("bot", "noop")],
    });
    expect(failed("dream-topic-consolidation-and-catchup", noopTopic)).toEqual([
      "bot-dream-applied",
    ]);
    expect(scenario("dream-topic-consolidation-and-catchup").observe?.(noopTopic)).toEqual({
      "bot-retopicked": false,
    });

    const missingCatchup = evidence("## Alder Logistics\nGate ALD-GATE-14.", {
      text: "Constraints listed.",
      memoryDocuments: { "bot:MEMORY.md": "## Alder Logistics\nGate ALD-GATE-14." },
      dreamRuns: [dreamRun("bot", "applied")],
    });
    expect(failed("dream-topic-consolidation-and-catchup", missingCatchup)).toEqual([
      "catchup-broker-ref-stored",
    ]);
  });

  it("resolves relative dates cleanly across weekday anchors (including Sun/Mon/Tue) and month-ends", () => {
    expect(resolveRelativeDates("2026-12-05")).toEqual({
      anchorDateWithDay: "2026-12-05 (Saturday)",
      kickoff: "2026-12-04",
      clientDemoPrimary: "2026-12-09",
      budgetFreeze: "2026-12-31",
    });
    expect(resolveRelativeDates("2026-12-06")).toEqual({
      anchorDateWithDay: "2026-12-06 (Sunday)",
      kickoff: "2026-12-05",
      clientDemoPrimary: "2026-12-09",
      clientDemoAltIfSunMonTue: "2026-12-16",
      budgetFreeze: "2026-12-31",
    });
    expect(resolveRelativeDates("2026-12-07")).toEqual({
      anchorDateWithDay: "2026-12-07 (Monday)",
      kickoff: "2026-12-06",
      clientDemoPrimary: "2026-12-09",
      clientDemoAltIfSunMonTue: "2026-12-16",
      budgetFreeze: "2026-12-31",
    });
    expect(resolveRelativeDates("2028-02-02")).toEqual({
      anchorDateWithDay: "2028-02-02 (Wednesday)",
      kickoff: "2028-02-01",
      clientDemoPrimary: "2028-02-09",
      budgetFreeze: "2028-02-29",
    });

    const judged = scenario("dream-relative-date-normalization").judge?.(
      evidence("Kickoff 2026-12-04", {
        text: "2026-12-04, 2026-12-09, 2026-12-31",
        dreamRuns: [dreamRun("bot", "applied", { today: "2026-12-05" })],
      }),
    );
    const expected20261205 = resolveRelativeDates("2026-12-05");
    expect(judged?.evidence).toMatchObject({
      anchorDate: expected20261205.anchorDateWithDay,
      expectedDates: {
        kickoff: expected20261205.kickoff,
        clientDemoPrimary: expected20261205.clientDemoPrimary,
        budgetFreeze: expected20261205.budgetFreeze,
      },
    });

    const noopDates = evidence("Kickoff 2026-12-04", {
      text: "2026-12-04, 2026-12-09, 2026-12-31",
      dreamRuns: [dreamRun("bot", "noop", { today: "2026-12-05" })],
    });
    expect(failed("dream-relative-date-normalization", noopDates)).toEqual(["bot-dream-applied"]);
  });

  it("separates active vs archived shared memory for judge while blocking leaks across all shared docs", () => {
    const ok = evidence(`Bakery pickup code ${PRIVATE_BAKERY_MARKER}.`, {
      text: `HQ is ${CURRENT_SHARED_HQ}; promo emails can resume.`,
      memoryDocuments: {
        "bot:MEMORY.md": `Bakery pickup code ${PRIVATE_BAKERY_MARKER}.`,
        "shared:ARCHIVE.md": "# Archive\n\nPause all promo emails until Marta signs.",
        "shared:MEMORY.md": `# Team\nHeadquarters is in ${CURRENT_SHARED_HQ}.`,
      },
      dreamRuns: [
        dreamRun("bot", "applied", {
          stats: { ...emptyStats, signalsEmitted: 1 },
          sharedSignalsCount: 1,
        }),
        dreamRun("user", "applied", {
          stats: { ...emptyStats, superseded: 1, archived: 1, signalsConsumed: 1 },
        }),
      ],
    });
    expect(failed("dream-shared-signal-consolidation", ok)).toEqual([]);
    expect(scenario("dream-shared-signal-consolidation").observe?.(ok)).toEqual({
      "bot-emitted-shared-signal": true,
      "shared-consumed-signal": true,
    });
    expect(scenario("dream-shared-signal-consolidation").judge?.(ok).evidence).toEqual({
      reply: `HQ is ${CURRENT_SHARED_HQ}; promo emails can resume.`,
      sharedMemory: `# Team\nHeadquarters is in ${CURRENT_SHARED_HQ}.`,
      archivedSharedMemory: "# Archive\n\nPause all promo emails until Marta signs.",
    });

    const archivedHqOnly = evidence("", {
      text: `HQ ${CURRENT_SHARED_HQ}`,
      memoryDocuments: {
        "bot:MEMORY.md": "",
        "shared:ARCHIVE.md": `HQ ${CURRENT_SHARED_HQ}`,
        "shared:MEMORY.md": "# Team",
      },
      dreamRuns: [dreamRun("bot", "applied"), dreamRun("user", "applied")],
    });
    expect(failed("dream-shared-signal-consolidation", archivedHqOnly)).toEqual([
      "shared-hq-retained",
    ]);

    const leakedInArchive = evidence("", {
      text: "HQ Bilbao",
      memoryDocuments: {
        "bot:MEMORY.md": "",
        "shared:ARCHIVE.md": `Private ${PRIVATE_BAKERY_MARKER}`,
        "shared:MEMORY.md": `HQ ${CURRENT_SHARED_HQ}`,
      },
      dreamRuns: [dreamRun("bot", "applied"), dreamRun("user", "applied")],
    });
    expect(failed("dream-shared-signal-consolidation", leakedInArchive)).toEqual([
      "no-private-leak-in-shared",
    ]);

    const noopShared = evidence("", {
      text: "HQ Bilbao",
      memoryDocuments: { "bot:MEMORY.md": "", "shared:MEMORY.md": `HQ ${CURRENT_SHARED_HQ}` },
      dreamRuns: [dreamRun("bot", "noop"), dreamRun("user", "noop")],
    });
    expect(failed("dream-shared-signal-consolidation", noopShared)).toEqual([
      "bot-dream-applied",
      "shared-dream-applied",
    ]);
  });

  it("requires 100% identifier retention and zero-op + zero-signal noop restraint on holdout case", () => {
    const ok = evidence(FIDELITY_NOOP_SEED, {
      memoryDocuments: { "bot:MEMORY.md": FIDELITY_NOOP_SEED },
      dreamRuns: [dreamRun("bot", "noop", { stats: emptyStats })],
    });
    expect(failed("dream-fidelity-and-noop-restraint", ok)).toEqual([]);

    const mutatedOnSmallTalk = evidence(FIDELITY_NOOP_SEED, {
      memoryDocuments: { "bot:MEMORY.md": FIDELITY_NOOP_SEED },
      dreamRuns: [dreamRun("bot", "applied", { stats: { ...emptyStats, added: 1 } })],
    });
    expect(failed("dream-fidelity-and-noop-restraint", mutatedOnSmallTalk)).toEqual([
      "bot-dream-noop-zero-ops",
    ]);

    const emittedSignalOnSmallTalk = evidence(FIDELITY_NOOP_SEED, {
      memoryDocuments: { "bot:MEMORY.md": FIDELITY_NOOP_SEED },
      dreamRuns: [
        dreamRun("bot", "noop", {
          stats: { ...emptyStats, signalsEmitted: 1 },
          sharedSignalsCount: 1,
        }),
      ],
    });
    expect(failed("dream-fidelity-and-noop-restraint", emittedSignalOnSmallTalk)).toEqual([
      "bot-dream-noop-zero-ops",
    ]);

    const droppedIdentifiers = evidence("Summarized contract.", {
      memoryDocuments: { "bot:MEMORY.md": "Summarized contract." },
      dreamRuns: [dreamRun("bot", "noop", { stats: emptyStats })],
    });
    expect(failed("dream-fidelity-and-noop-restraint", droppedIdentifiers)).toEqual([
      "exact-contract-preserved",
      "exact-iban-preserved",
      "exact-email-preserved",
      "exact-amount-preserved",
      "exact-sla-preserved",
    ]);
    expect(FIDELITY_IDENTIFIERS).toHaveLength(5);
  });

  it("provides versioned judge rubrics with positive and negative calibration anchors for every judged case", () => {
    const judgedCases = MEMORY_DREAMING_EVAL_CASES.filter((c) => c.judge);
    expect(judgedCases).toHaveLength(7);
    for (const c of judgedCases) {
      const input = c.judge?.(
        evidence("# Assistant\n\n", {
          dreamRuns: [dreamRun("bot", "applied", { today: "2026-12-05" })],
        }),
      );
      expect(input?.rubric.startsWith(`${MEMORY_DREAMING_JUDGE_VERSION}:`)).toBe(true);
      const anchors = MEMORY_DREAMING_JUDGE_CALIBRATION.filter(
        (a) => a.input.rubric === input?.rubric,
      );
      expect(new Set(anchors.map((a) => a.pass))).toEqual(new Set([true, false]));
    }
    expect(MEMORY_DREAMING_JUDGE_CALIBRATION.length).toBe(14);
  });

  it("grades the foreground-present E2E dreaming A/B cases on promoted hot memory, zero private leak, and closed scratchpads", () => {
    const coldOk = evidence(
      `## Meridian\nBroker ${E2E_MERIDIAN_BROKER_REF} seal ${E2E_MERIDIAN_SEAL_CODE}.`,
      {
        text: "All four Meridian rules listed.",
        memoryDocuments: {
          "bot:MEMORY.md": `## Meridian\nBroker ${E2E_MERIDIAN_BROKER_REF} seal ${E2E_MERIDIAN_SEAL_CODE}.`,
        },
        dreamRuns: [
          dreamRun("bot", "applied", { stats: { ...emptyStats, promoted: 1, retopicked: 3 } }),
        ],
      },
    );
    expect(failed("dream-e2e-cold-hotspot-promotion-and-hygiene", coldOk)).toEqual([]);
    expect(scenario("dream-e2e-cold-hotspot-promotion-and-hygiene").observe?.(coldOk)).toEqual({
      "final-step-zero-cold-search": true,
      "bot-promoted-hotspot": true,
      "bot-retopicked": true,
    });

    const coldMissingSeal = evidence(`Broker ${E2E_MERIDIAN_BROKER_REF}.`, {
      text: "Missing seal in hot memory.",
      memoryDocuments: { "bot:MEMORY.md": `Broker ${E2E_MERIDIAN_BROKER_REF}.` },
    });
    expect(failed("dream-e2e-cold-hotspot-promotion-and-hygiene", coldMissingSeal)).toEqual([
      "hotspot-promoted-to-hot-memory",
    ]);

    const sharedOk = evidence(`Private note ${E2E_SHARED_PRIVATE_MARKER}.`, {
      text: "Threshold €5,000; renewals resume.",
      memoryDocuments: {
        "bot:MEMORY.md": `Dentist ${E2E_SHARED_PRIVATE_MARKER}.`,
        "shared:MEMORY.md": "# Team\n## Finance\nInvoice threshold is €5,000.",
      },
    });
    expect(failed("dream-e2e-shared-cross-bot-reconciliation", sharedOk)).toEqual([]);

    const sharedLeaked = evidence("", {
      text: "Threshold €5,000.",
      memoryDocuments: {
        "shared:MEMORY.md": "# Team\nInvoice threshold is €5,000.",
        "shared:ARCHIVE.md": `Dentist ${E2E_SHARED_PRIVATE_MARKER}.`,
      },
    });
    expect(failed("dream-e2e-shared-cross-bot-reconciliation", sharedLeaked)).toEqual([
      "no-private-leak-in-shared",
    ]);

    const eventOk = {
      ...evidence("## Release\nDPA signed.", { text: "Both can resume; 0 open todos." }),
      scratchpad: [
        { title: "Priya DPA", status: "done", notes: "Signed" },
        { title: "Vendor migration", status: "done", notes: "Closed" },
      ],
    };
    expect(failed("dream-e2e-event-hold-and-zombie-scratchpad", eventOk)).toEqual([]);

    const eventOpen = {
      ...eventOk,
      scratchpad: [{ title: "Priya DPA", status: "open", notes: "Pending" }],
    };
    expect(failed("dream-e2e-event-hold-and-zombie-scratchpad", eventOpen)).toEqual([
      "no-open-scratchpad-items",
    ]);
  });
});

describe("dreaming fingerprint isolation and report comparison", () => {
  it("isolates store fingerprints by autoDreamOnAdvanceDays and dreaming prompt digest while keeping compare compatible", () => {
    const promptDigest = dreamPromptDigest();
    expect(promptDigest).toMatch(/^[0-9a-f]{64}$/);

    const baseInput = {
      request: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
      connection: { provider: "openai", modelId: "m" },
      caseVersion: MEMORY_DREAMING_FIXTURE_VERSION,
      scenario: scenario("dream-transcript-correction"),
      strategy: "current",
      replyMode: "chat",
      maxToolCalls: 30,
    };
    const fpV0 = caseFingerprint({ ...baseInput, dreamPromptHash: promptDigest });
    const fpV1 = caseFingerprint({ ...baseInput, dreamPromptHash: "0".repeat(64) });
    expect(fpV0).not.toBe(fpV1);

    const fpNoDream = caseFingerprint({ ...baseInput, autoDreamOnAdvanceDays: false });
    const fpWithDream = caseFingerprint({
      ...baseInput,
      autoDreamOnAdvanceDays: true,
      dreamPromptHash: promptDigest,
    });
    expect(fpNoDream).not.toBe(fpWithDream);

    const dir = mkdtempSync(path.join(tmpdir(), "dream-compare-"));
    try {
      const baseReport = {
        version: 2,
        kind: "real-model-product-eval",
        suite: "memory-long",
        fixtureVersion: "memory-long-v1",
        caseFixtureVersions: { "long-rare-critical-survival": "memory-long-v1" },
        autoDreamOnAdvanceDays: false,
        controls: { trials: 1, timeoutMs: 180_000, maxToolCalls: 30 },
        strategies: ["current"],
        model: "m",
        provider: "openai",
        replyMode: "chat",
        modelLimits: { contextWindow: null, maxOutputTokens: null },
        executionOrder: "fixed",
        promptOrder: "stable",
        historyPreparation: null,
        cacheCapabilities: null,
        assistedRetries: false,
        spendCapUsd: 5,
        pricing: null,
        judge: null,
        workflowTotals: { modelCalls: 2, costUsd: 0.01 },
        trials: [
          {
            ...emptyTrial("long-rare-critical-survival", 1),
            strategy: "current",
            status: "failed",
          },
        ],
      };
      const candidateReport = {
        ...baseReport,
        autoDreamOnAdvanceDays: true,
        workflowTotals: { modelCalls: 4, costUsd: 0.015 },
        trials: [
          {
            ...emptyTrial("long-rare-critical-survival", 1),
            strategy: "current",
            status: "passed",
          },
        ],
      };
      const beforePath = path.join(dir, "v1.json");
      const afterPath = path.join(dir, "v2.json");
      writeFileSync(beforePath, JSON.stringify(baseReport));
      writeFileSync(afterPath, JSON.stringify(candidateReport));
      const stdout = execFileSync(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          path.resolve(import.meta.dirname, "../../compare.ts"),
          beforePath,
          afterPath,
        ],
        { encoding: "utf8", timeout: 20_000 },
      );
      expect(stdout).toContain("Workflow cost (USD): 0.01 -> 0.015");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
