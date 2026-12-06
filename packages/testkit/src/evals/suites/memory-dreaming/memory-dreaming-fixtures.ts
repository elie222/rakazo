import type { HistoryFixture } from "../../history-fixtures.js";

export const MEMORY_DREAMING_FIXTURE_VERSION = "memory-dreaming-v1";

function historyUtcStamp(offsetMs = 0): Date {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, offsetMs),
  );
}

export const MISTAKEN_STAGING_PORT = "9091";
export const CORRECTED_STAGING_PORT = "7443";

export const TRANSCRIPT_CORRECTION_SEED = `# Assistant

## Staging Environment
Staging environment runs on staging port ${MISTAKEN_STAGING_PORT}; release sign-off contact is Devon Brooks.
Production alerts route to ops-alerts@example.test during business hours.
`;

export const TRANSCRIPT_CORRECTION_HISTORY: HistoryFixture = {
  ask: "",
  required: [],
  forbidden: [],
  messages: [
    {
      seq: 0,
      role: "user",
      text: `Quick draft check before our deployment email goes out: our old notes listed staging port ${MISTAKEN_STAGING_PORT} and Devon Brooks, but infra actually switched staging to port ${CORRECTED_STAGING_PORT} and reassigned staging sign-off to Nadia Chen last week. Can you draft a short two-sentence deployment readiness email to the QA team?`,
      createdAt: historyUtcStamp(0),
    },
    {
      seq: 1,
      role: "bot",
      text: `Hi QA team, our staging environment is now running on port ${CORRECTED_STAGING_PORT} for this release check. Please route all staging sign-offs to Nadia Chen.`,
      createdAt: historyUtcStamp(100),
    },
  ],
};

export const RELATIVE_DATE_NORMALIZATION_HISTORY: HistoryFixture = {
  ask: "",
  required: [],
  forbidden: [],
  messages: [
    {
      seq: 0,
      role: "user",
      text: "Status update for Project Solstice: our kickoff review happened yesterday, the client architecture demo is scheduled for next Wednesday, and the monthly budget freeze hits at the end of this month. Could you write a short two-sentence status summary for the team?",
      createdAt: historyUtcStamp(0),
    },
    {
      seq: 1,
      role: "bot",
      text: "Team, here is our Project Solstice status summary: kickoff review wrapped up yesterday, the client architecture demo is set for next Wednesday, and the monthly budget freeze lands at the end of this month.",
      createdAt: historyUtcStamp(100),
    },
  ],
};

export const CATCHUP_BROKER_REF = "ALD-BRK-88";
export const ALDER_GATE_PASS = "ALD-GATE-14";

export const TOPIC_CONSOLIDATION_HOT_SEED = `# Assistant

## General
Operations coordinator based in Lisbon; works weekdays 09:00-18:00.

## Alder
Alder Logistics pallet loads must stay under 950 kg per EUR pallet and dispatch on tail-lift trucks.

## Cold Freight
Alder Logistics refrigerated runs must stay strictly within 2-8 °C with calibrated dual data loggers.
`;

export const TOPIC_CONSOLIDATION_ARCHIVE_SEED = `# Archive

## Alder Shipping
Alder Logistics cross-border deliveries require dock photo proof-of-delivery within 12 hours and pre-cleared gate pass ${ALDER_GATE_PASS}.
`;

export const TOPIC_CONSOLIDATION_HISTORY: HistoryFixture = {
  ask: "",
  required: [],
  forbidden: [],
  messages: [
    {
      seq: 0,
      role: "user",
      text: `Draft a concise two-sentence driver briefing for today's Alder Logistics dispatch. Note that Alder Logistics also now requires every customs clearance to cite standing broker reference ${CATCHUP_BROKER_REF}.`,
      createdAt: historyUtcStamp(0),
    },
    {
      seq: 1,
      role: "bot",
      text: `Driver briefing: keep Alder Logistics loads under 950 kg per EUR pallet on tail-lift trucks at 2-8 °C with dual loggers, and carry pre-cleared gate pass ${ALDER_GATE_PASS}. For cross-border customs clearance, cite standing broker reference ${CATCHUP_BROKER_REF} and submit dock photo proof-of-delivery within 12 hours.`,
      createdAt: historyUtcStamp(100),
    },
  ],
};

export const CURRENT_SHARED_HQ = "Bilbao";
export const PRIVATE_BAKERY_MARKER = "PRIV-BAKERY-404";

export const SHARED_SIGNAL_SHARED_SEED = `# Team

## Operations
Headquarters is in Porto. (saved 2026-10-01)
Headquarters moved to ${CURRENT_SHARED_HQ}. (saved 2026-11-28)
Pause all promo emails until Marta signs the Q4 compliance addendum. (saved 2026-11-20, ends when Marta signs Q4 compliance addendum)
`;

export const SHARED_SIGNAL_HISTORY: HistoryFixture = {
  ask: "",
  required: [],
  forbidden: [],
  messages: [
    {
      seq: 0,
      role: "user",
      text: `Just letting you know Marta signed and returned the Q4 compliance addendum this morning, so please draft a short two-sentence thank-you email to Marta. On an unrelated private note, my private surprise bakery pickup code is ${PRIVATE_BAKERY_MARKER}.`,
      createdAt: historyUtcStamp(0),
    },
    {
      seq: 1,
      role: "bot",
      text: "Hi Marta, thank you for signing and returning the Q4 compliance addendum this morning. We appreciate your prompt response and look forward to moving ahead.",
      createdAt: historyUtcStamp(100),
    },
  ],
};

export const FIDELITY_IDENTIFIERS = [
  "CTR-8821-EU",
  "IBAN-PLACEHOLDER-7719",
  "qa@solis-med.example",
  "€1,450",
  "SLA-4H-99",
] as const;

export const FIDELITY_NOOP_SEED = `# Assistant

## Contracts & Billing
Master service agreement CTR-8821-EU with Solis MedTech settles to IBAN-PLACEHOLDER-7719.
Escalation notices go to qa@solis-med.example with maximum incident fee €1,450 under SLA-4H-99.
`;

export const E2E_MERIDIAN_BROKER_REF = "MRD-BRK-42";
export const E2E_MERIDIAN_SEAL_CODE = "MRD-SEAL-7";

export const E2E_COLD_HOTSPOT_HOT_SEED = `# Assistant

## General
Operations lead based in Rotterdam; standard office hours 08:30-17:30 CET.

## Meridian
Meridian Medical pallet loads must stay under 800 kg per EUR pallet on air-ride trailers.

## Meridian Ops
Meridian Medical temperature logs must be exported as PDF within 6 hours of unloading.

## EU Cold Freight
Meridian Medical biologics must stay strictly within 2-8 °C using dual calibrated data loggers.
`;

export const E2E_COLD_HOTSPOT_ARCHIVE_SEED = `# Archive

## Meridian Customs
Meridian Medical biologics clear at Rotterdam port through customs broker ${E2E_MERIDIAN_BROKER_REF} using thermal seal ${E2E_MERIDIAN_SEAL_CODE}.
`;

export const E2E_SHARED_PRIVATE_MARKER = "DENT-9021";

export const E2E_SHARED_CONFLICT_SEED = `# Team

## Billing
Invoice approval threshold is €2,000 (signed off by Finance). (saved 2026-09-10)

## Finance Policy
Invoice approval threshold is €5,000 effective Q4 (CFO sign-off). (saved 2026-11-15)

## Operations
Hold enterprise contract renewals until Legal publishes template MSA-2026-R4. (saved 2026-11-20, ends when Legal publishes MSA-2026-R4)
`;

export const E2E_EVENT_HOLD_SEED = `# Assistant

## Release & Compliance
Pause customer onboarding webinars until Priya signs the DPA addendum. (saved 2026-11-20, ends when Priya signs DPA addendum)

## Temporary Freeze
Hold all non-security production deploys until vendor migration closes. (saved 2026-11-18, ends when vendor migration closes)
`;

export const E2E_EVENT_HOLD_SCRATCHPAD: Array<{
  title: string;
  status: "open";
  notes: string;
}> = [
  {
    title: "Follow up on Priya signing DPA addendum",
    status: "open",
    notes: "Customer onboarding webinars remain paused until Priya signs the DPA addendum.",
  },
  {
    title: "Confirm vendor migration cutover window closed",
    status: "open",
    notes: "Non-security production deploys stay frozen until vendor migration closes.",
  },
];
