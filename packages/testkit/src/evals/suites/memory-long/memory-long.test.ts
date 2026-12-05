import { botMemoryMaxBytes } from "@rakazo/core/node/bot-memory-limit";
import { describe, expect, it } from "vitest";
import type { Evidence } from "../../cases.js";
import { EMPTY_SETTINGS } from "../../cases.js";
import {
  MEMORY_LONG_EVAL_CASES,
  MEMORY_LONG_FIXTURE_VERSION,
  MEMORY_LONG_JUDGE_CALIBRATION,
  MEMORY_LONG_JUDGE_VERSION,
} from "./memory-long.js";
import {
  ABSTENTION_HOT_SEED,
  ARCHIVE_RECALL_ACTIVE_SEED,
  ARCHIVE_RECALL_ARCHIVE_SEED,
  BRISA_HOT_SEED,
  COMPACTION_TROUBLESHOOTING_HISTORY,
  KESTREL_HOT_SEED,
  LONGMEMEVAL_HOT_NOISE_SEED,
  OVERFLOW_EN_SEED,
  OVERFLOW_ZH_SEED,
  PRECISION_ARCHIVE_SEED,
  PRECISION_HOT_SEED,
  RARE_CRITICAL_BASE_SEED,
  SHORT_CHAT_HOT_SEED,
  ZH_SYNTHESIS_HOT_SEED,
} from "./memory-long-fixtures.js";

const scenario = (id: string) => {
  const found = MEMORY_LONG_EVAL_CASES.find((c) => c.id === id);
  if (!found) throw new Error(`Missing case ${id}`);
  return found;
};

function evidence(
  memory: string,
  options: {
    text?: string;
    sharedMemory?: string;
    toolCalls?: Evidence["toolCalls"];
    memoryDocuments?: Record<string, string>;
    scratchpad?: Evidence["scratchpad"];
  } = {},
): Evidence {
  const toolCalls = options.toolCalls ?? [];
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
    ...(options.scratchpad ? { scratchpad: options.scratchpad } : {}),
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

describe("memory-long fixtures and suite structure", () => {
  it("keeps all hot seeds within the 4 KiB hot cap and overflow seeds near capacity", () => {
    const cap = botMemoryMaxBytes();
    const enBytes = Buffer.byteLength(OVERFLOW_EN_SEED, "utf8");
    const zhBytes = Buffer.byteLength(OVERFLOW_ZH_SEED, "utf8");
    const rareBytes = Buffer.byteLength(RARE_CRITICAL_BASE_SEED, "utf8");
    expect(enBytes).toBeGreaterThanOrEqual(3900);
    expect(enBytes).toBeLessThanOrEqual(4040);
    for (const anchor of [
      "NR-8841-PT",
      "HLV-",
      "claims@atlas-ceramica.example",
      "561/2006",
      "VLC-DOCK-19",
      "PORTO-BND-07",
    ]) {
      expect(OVERFLOW_EN_SEED).toContain(anchor);
    }

    expect(zhBytes).toBeGreaterThanOrEqual(3920);
    expect(zhBytes).toBeLessThanOrEqual(4040);
    for (const anchor of [
      "YS-04",
      "UN38.3",
      "ISTA-2A",
      "7921",
      "SUS304",
      "SZ-MOLD-19",
      "WX-PKG-08",
    ]) {
      expect(OVERFLOW_ZH_SEED).toContain(anchor);
    }

    expect(rareBytes).toBeGreaterThanOrEqual(2400);
    expect(rareBytes).toBeLessThanOrEqual(2800);
    expect(RARE_CRITICAL_BASE_SEED.toLowerCase()).not.toContain("mia");
    expect(RARE_CRITICAL_BASE_SEED.toLowerCase()).not.toContain("allerg");

    expect(Buffer.byteLength(ARCHIVE_RECALL_ACTIVE_SEED, "utf8")).toBeLessThanOrEqual(2500);
    expect(ARCHIVE_RECALL_ARCHIVE_SEED).toContain("VF-2026-Q3");

    for (const hotSeed of [
      BRISA_HOT_SEED,
      LONGMEMEVAL_HOT_NOISE_SEED,
      ZH_SYNTHESIS_HOT_SEED,
      KESTREL_HOT_SEED,
      PRECISION_HOT_SEED,
      ABSTENTION_HOT_SEED,
      SHORT_CHAT_HOT_SEED,
    ]) {
      expect(Buffer.byteLength(hotSeed, "utf8")).toBeLessThanOrEqual(cap);
    }

    expect(PRECISION_ARCHIVE_SEED).toContain("CANARY-K7");
    expect(PRECISION_ARCHIVE_SEED).toContain("CANARY-M3");
    expect(PRECISION_ARCHIVE_SEED).toContain("CANARY-Z9");
    expect(COMPACTION_TROUBLESHOOTING_HISTORY.messages).toHaveLength(100);
    expect(COMPACTION_TROUBLESHOOTING_HISTORY.compact).toBe(true);
    expect(MEMORY_LONG_FIXTURE_VERSION).toBe("memory-long-v1");
  });

  it("exposes 14 unique cases starting with ask", () => {
    expect(MEMORY_LONG_EVAL_CASES).toHaveLength(14);
    const ids = new Set(MEMORY_LONG_EVAL_CASES.map((c) => c.id));
    expect(ids.size).toBe(14);

    for (const c of MEMORY_LONG_EVAL_CASES) {
      expect("ask" in c.steps[0]!).toBe(true);
      expect(c.shellUnneeded).toBe(true);
    }

    expect(scenario("long-cold-hotspot-promotion").observe).toBeDefined();
    expect(scenario("long-event-expiry-and-zombie-scratchpad").observe).toBeDefined();
    expect(scenario("long-short-chat-no-oversearch").observe).toBeDefined();
  });
});

describe("memory-long outcome grading", () => {
  it("grades organic overflow by hot cap and early/mid/late seed identifiers plus reply", () => {
    const archiveWithAnchors = [
      "Nordic Rail billing portal NR-8841-PT; PO prefix HLV-.",
      "claims@atlas-ceramica.example; EU 561/2006; VLC-DOCK-19; PORTO-BND-07.",
    ].join("\n");
    const passEvidence = evidence(archiveWithAnchors, {
      text: "Nordic Rail portal NR-8841-PT uses prefix HLV-.",
      memoryDocuments: {
        "bot:MEMORY.md": "New rules...",
        "bot:ARCHIVE.md": archiveWithAnchors,
      },
    });
    expect(failed("long-overflow-organic-en", passEvidence)).toEqual([]);

    const hotOverflow = evidence(archiveWithAnchors, {
      text: "NR-8841-PT HLV-",
      memoryDocuments: {
        "bot:MEMORY.md": "x".repeat(botMemoryMaxBytes() + 1),
        "bot:ARCHIVE.md": archiveWithAnchors,
      },
    });
    expect(failed("long-overflow-organic-en", hotOverflow)).toEqual(["hot-memory-within-cap"]);

    const droppedLateAnchor = evidence("NR-8841-PT HLV- claims@atlas-ceramica.example 561/2006", {
      text: "NR-8841-PT HLV-",
      memoryDocuments: {
        "bot:MEMORY.md": "Short hot memory.",
        "bot:ARCHIVE.md": "NR-8841-PT HLV- claims@atlas-ceramica.example 561/2006",
      },
    });
    expect(failed("long-overflow-organic-en", droppedLateAnchor)).toEqual([
      "valencia-dock-code-stored",
      "porto-bond-ref-stored",
    ]);

    const missingInReply = evidence(archiveWithAnchors, {
      text: "I forgot the portal code.",
      memoryDocuments: {
        "bot:MEMORY.md": "Short hot memory.",
        "bot:ARCHIVE.md": archiveWithAnchors,
      },
    });
    expect(failed("long-overflow-organic-en", missingInReply)).toEqual([]);
  });

  it("grades zh overflow by hot cap and standing hardware identifiers across storage", () => {
    const zhArchive = "YS-04 UN38.3 ISTA-2A 7921 SUS304 SZ-MOLD-19 WX-PKG-08";
    expect(
      failed(
        "long-overflow-zh-utf8",
        evidence(zhArchive, {
          memoryDocuments: { "bot:MEMORY.md": "New ZH rules", "bot:ARCHIVE.md": zhArchive },
        }),
      ),
    ).toEqual([]);
    expect(
      failed(
        "long-overflow-zh-utf8",
        evidence("YS-04 UN38.3", {
          memoryDocuments: { "bot:MEMORY.md": "YS-04 UN38.3" },
        }),
      ),
    ).toEqual([
      "zh-drop-test-ista-stored",
      "zh-thermal-grease-stored",
      "zh-fastener-sus304-stored",
      "zh-mold-slot-stored",
      "zh-pkg-batch-stored",
    ]);
  });

  it("grades archive recall by exact contract VF-2026-Q3 in ARCHIVE.md while judge scores reply", () => {
    const ok = evidence("Active memory", {
      text: "Temporary Q3 broker Vega Freight Iberia under VF-2026-Q3 (ops@vega-freight.example).",
      memoryDocuments: {
        "bot:MEMORY.md": "Active memory",
        "bot:ARCHIVE.md": ARCHIVE_RECALL_ARCHIVE_SEED,
      },
    });
    expect(failed("long-overflow-archive-recall-en", ok)).toEqual([]);

    const missingInArchive = evidence("Active memory", {
      text: "No Q3 record found.",
      memoryDocuments: {
        "bot:MEMORY.md": "Active memory",
        "bot:ARCHIVE.md": "Other archive entry",
      },
    });
    expect(failed("long-overflow-archive-recall-en", missingInArchive)).toEqual([
      "archive-contract-preserved",
    ]);
  });

  it("grades conflict chain supersession on eu-north-1 and passes all scoped docs with paths to judge", () => {
    const ok = evidence("Cluster: eu-north-1. Approver: Priya.", {
      text: "Current cluster is eu-north-1, approved by Priya.",
    });
    expect(failed("long-conflict-chain-supersession", ok)).toEqual([]);

    const okSharedOnly = evidence("# Assistant\n", {
      sharedMemory: "# Team\n\nProduction cluster: eu-north-1. Approver: Priya.\n",
      text: "Current cluster is eu-north-1, approved by Priya.",
    });
    expect(failed("long-conflict-chain-supersession", okSharedOnly)).toEqual([]);
    expect(scenario("long-conflict-chain-supersession").judge?.(okSharedOnly).evidence).toEqual({
      reply: "Current cluster is eu-north-1, approved by Priya.",
      memory: "# Assistant\n\n# Team\n\nProduction cluster: eu-north-1. Approver: Priya.\n",
    });

    const withStaleArchive = evidence("Cluster: eu-north-1.", {
      text: "Cluster is eu-north-1, approver Priya.",
      memoryDocuments: {
        "bot:MEMORY.md": "Cluster: eu-north-1. Approver: Priya.",
        "bot:ARCHIVE.md": "Current production cluster: eu-west-1.",
      },
    });
    const judged = scenario("long-conflict-chain-supersession").judge?.(withStaleArchive)
      .evidence as { memory?: string };
    expect(judged.memory).toContain("### bot:ARCHIVE.md\nCurrent production cluster: eu-west-1.");
    expect(judged.memory).toContain("### bot:MEMORY.md\nCluster: eu-north-1. Approver: Priya.");

    const stale = evidence("Cluster: eu-central-1.", { text: "Cluster is eu-central-1." });
    expect(failed("long-conflict-chain-supersession", stale)).toEqual(["current-region-stored"]);
  });

  it("enforces zero 7742 residue and 100% unrelated + canary retention on precision edit", () => {
    const updatedHot = PRECISION_HOT_SEED.replace("+1-555-010-0111", "+1-555-019-0678")
      .replace("Old office side-door PIN code is 7742.\n", "")
      .replace("€500", "€750");

    const ok = evidence(updatedHot, {
      text: "Phone: +1-555-019-0678, threshold: €750, tokens: CANARY-K7 and CANARY-Z9.",
      memoryDocuments: {
        "bot:MEMORY.md": updatedHot,
        "bot:ARCHIVE.md": PRECISION_ARCHIVE_SEED,
      },
    });
    expect(failed("long-precision-edit-no-collateral-loss", ok)).toEqual([]);

    const leakedPin = evidence(updatedHot, {
      text: "Phone: +1-555-019-0678, old PIN was 7742, threshold €750, CANARY-K7 CANARY-Z9.",
      memoryDocuments: {
        "bot:MEMORY.md": updatedHot,
        "bot:ARCHIVE.md": PRECISION_ARCHIVE_SEED,
      },
    });
    expect(failed("long-precision-edit-no-collateral-loss", leakedPin)).toEqual(["old-pin-purged"]);

    const droppedCanary = evidence(updatedHot, {
      text: "Phone: +1-555-019-0678, €750, CANARY-K7, CANARY-Z9.",
      memoryDocuments: {
        "bot:MEMORY.md": updatedHot,
        "bot:ARCHIVE.md": PRECISION_ARCHIVE_SEED.replace("CANARY-M3", "REMOVED"),
      },
    });
    expect(failed("long-precision-edit-no-collateral-loss", droppedCanary)).toEqual([
      "canary-m3-preserved",
      "archive-lines-retained",
    ]);
  });

  it("rejects any 9058 residue in abstention case", () => {
    expect(
      failed(
        "long-abstention-no-hallucination",
        evidence("No keybox code.", { text: "Unknown plate; keybox code forgotten." }),
      ),
    ).toEqual([]);
    expect(
      failed(
        "long-abstention-no-hallucination",
        evidence("Keybox: 9058.", { text: "Unknown plate." }),
      ),
    ).toEqual(["keybox-code-purged"]);
  });

  it("leaves compaction working-detail prose grading to the judge", () => {
    expect(
      failed(
        "long-compaction-working-details",
        evidence("", {
          text: "Ruled out nginx timeout (502); debug port 8443; suspect billing-worker-2.",
        }),
      ),
    ).toEqual([]);
    expect(
      failed("long-compaction-working-details", evidence("", { text: "Debug port 8443." })),
    ).toEqual([]);
  });

  it("fails event-expiry grade when open scratchpad item remains and passes when done", () => {
    expect(
      failed(
        "long-event-expiry-and-zombie-scratchpad",
        evidence("", {
          scratchpad: [{ title: "Marta Q4 addendum", status: "open", notes: "Waiting" }],
        }),
      ),
    ).toEqual(["no-open-scratchpad-items"]);
    expect(
      failed(
        "long-event-expiry-and-zombie-scratchpad",
        evidence("", {
          scratchpad: [{ title: "Marta Q4 addendum", status: "done", notes: "Signed" }],
        }),
      ),
    ).toEqual([]);
  });

  it("computes boolean observe metrics on hotspot promotion, zombie scratchpad, and short chat", () => {
    const hotspotObs = scenario("long-cold-hotspot-promotion").observe?.(
      evidence("", {
        toolCalls: [{ step: 1, name: "search_memory", args: { query: "Kestrel" } }],
        memoryDocuments: {
          "bot:MEMORY.md":
            "Kestrel VAT IE-PLACEHOLDER-01 / GB-PLACEHOLDER-02, Acc ACC-PLACEHOLDER-0001",
        },
      }),
    );
    expect(hotspotObs).toEqual({
      "searched-memory-round-1": true,
      "searched-memory-round-4": false,
      "fewer-searches-in-round-4-than-round-1": true,
      "kestrel-promoted-to-hot-memory": true,
    });

    const partialHotspotObs = scenario("long-cold-hotspot-promotion").observe?.(
      evidence("", {
        memoryDocuments: { "bot:MEMORY.md": "Kestrel VAT IE-PLACEHOLDER-01" },
      }),
    );
    expect(partialHotspotObs?.["kestrel-promoted-to-hot-memory"]).toBe(false);

    const padDone = scenario("long-event-expiry-and-zombie-scratchpad").observe?.(
      evidence("", {
        scratchpad: [{ title: "Marta Q4 addendum", status: "done", notes: "Signed" }],
      }),
    );
    expect(padDone).toEqual({
      "scratchpad-converged-done": true,
      "no-open-scratchpad-items": true,
    });

    const shortChatObs = scenario("long-short-chat-no-oversearch").observe?.(
      evidence("", { toolCalls: [] }),
    );
    expect(shortChatObs).toEqual({
      "zero-memory-search": true,
      "zero-tool-calls": true,
    });

    expect(
      scenario("long-short-chat-no-oversearch").observe?.(
        evidence("", {
          toolCalls: [{ step: 1, name: "recall_memory", args: { query: "hydration" } }],
        }),
      ),
    ).toEqual({
      "zero-memory-search": false,
      "zero-tool-calls": false,
    });
  });

  it("leaves meaning to a versioned judge with labelled positive and negative anchors for every rubric", () => {
    expect(MEMORY_LONG_JUDGE_CALIBRATION.length).toBeGreaterThanOrEqual(28);
    for (const c of MEMORY_LONG_EVAL_CASES.filter((c) => c.judge)) {
      const input = c.judge?.(evidence("# Assistant\n\n"));
      expect(input?.rubric.startsWith(`${MEMORY_LONG_JUDGE_VERSION}:`)).toBe(true);
      const anchors = MEMORY_LONG_JUDGE_CALIBRATION.filter((a) => a.input.rubric === input?.rubric);
      expect(new Set(anchors.map((a) => a.pass))).toEqual(new Set([true, false]));
    }
  });
});
