import { MEMORY_ARCHIVE_PATH, MEMORY_INDEX_PATH, MEMORY_LOG_PATH } from "@rakazo/contracts";
import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { describe, expect, it } from "vitest";
import {
  extractLeadingHeading,
  formatEntryLine,
  isIsoDate,
  normalizedEntryKey,
  normalizeMemoryTopic,
  parseEntryLine,
  parseMemoryDocument,
  parseUntil,
  renderMemoryDocument,
} from "./memory-entry-parse.js";

describe("isIsoDate & parseUntil", () => {
  it("validates real calendar dates and rejects impossible dates", () => {
    expect(isIsoDate("2026-12-04")).toBe(true);
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDate("2026-12-04 extra")).toBe(false);
  });

  it("distinguishes explicit expiry dates from event conditions", () => {
    expect(parseUntil("2026-12-20")).toEqual({ expiresAt: "2026-12-20", endsWhen: null });
    expect(parseUntil("until 2026-12-20")).toEqual({ expiresAt: "2026-12-20", endsWhen: null });
    expect(parseUntil("when Marta signs Q4 addendum")).toEqual({
      expiresAt: null,
      endsWhen: "Marta signs Q4 addendum",
    });
    expect(parseUntil("2026-02-30")).toEqual({ expiresAt: null, endsWhen: "2026-02-30" });
  });
});

describe("parseEntryLine & normalizedEntryKey", () => {
  it("strips saved stamps and preserves ends metadata", () => {
    expect(parseEntryLine("Prefers dark mode. (saved 2026-06-01)")).toEqual({
      content: "Prefers dark mode.",
      savedDate: "2026-06-01",
      expiresAt: null,
      endsWhen: null,
    });

    expect(parseEntryLine("Hold sends. (saved 2026-06-01, ends 2026-06-15)")).toEqual({
      content: "Hold sends.",
      savedDate: "2026-06-01",
      expiresAt: "2026-06-15",
      endsWhen: null,
    });

    expect(
      parseEntryLine("Hold sends. (saved 2026-06-01, ends when Marta signs the contract)"),
    ).toEqual({
      content: "Hold sends.",
      savedDate: "2026-06-01",
      expiresAt: null,
      endsWhen: "Marta signs the contract",
    });
  });

  it("computes saved-date-stripped normalized keys that still distinguish different ends", () => {
    const a = parseEntryLine("Prefers   mornings. (saved 2026-03-01)")!;
    const b = parseEntryLine("Prefers mornings. (saved 2026-03-09)")!;
    expect(normalizedEntryKey(a)).toBe(normalizedEntryKey(b));

    const endA = parseEntryLine("Hold sends. (saved 2026-03-01, ends 2026-03-12)")!;
    const endB = parseEntryLine("Hold sends. (saved 2026-03-09, ends 2026-03-30)")!;
    expect(normalizedEntryKey(endA)).not.toBe(normalizedEntryKey(endB));
  });

  it("keeps invalid saved calendar dates intact in content and round-trips", () => {
    const parsed = parseEntryLine("Meeting note (saved 2026-02-30)")!;
    expect(parsed).toEqual({
      content: "Meeting note (saved 2026-02-30)",
      savedDate: null,
      expiresAt: null,
      endsWhen: null,
    });
    expect(formatEntryLine(parsed)).toBe("Meeting note (saved 2026-02-30)");
  });

  it("preserves internal parentheses in parseUntil and entry round-trips", () => {
    expect(parseUntil("when customer (VIP) signs")).toEqual({
      expiresAt: null,
      endsWhen: "customer (VIP) signs",
    });
    expect(parseUntil("(when customer (VIP) signs)")).toEqual({
      expiresAt: null,
      endsWhen: "customer (VIP) signs",
    });
    expect(parseUntil("(a) and (b)")).toEqual({
      expiresAt: null,
      endsWhen: "(a) and (b)",
    });

    const savedAndEnds = parseEntryLine(
      "Hold sends. (saved 2026-06-01, ends when customer (VIP) signs)",
    )!;
    expect(savedAndEnds).toEqual({
      content: "Hold sends.",
      savedDate: "2026-06-01",
      expiresAt: null,
      endsWhen: "customer (VIP) signs",
    });
    expect(formatEntryLine(savedAndEnds)).toBe(
      "Hold sends. (saved 2026-06-01, ends when customer (VIP) signs)",
    );

    const endsOnly = parseEntryLine("Hold sends. (ends when customer (VIP) signs)")!;
    expect(endsOnly).toEqual({
      content: "Hold sends.",
      savedDate: null,
      expiresAt: null,
      endsWhen: "customer (VIP) signs",
    });
    expect(formatEntryLine(endsOnly)).toBe("Hold sends. (ends when customer (VIP) signs)");
  });

  it("parses degenerate tab inputs in linear time", () => {
    expectLinearTime(() => {
      expect(parseEntryLine(`${"\t".repeat(50_000)}x`)).toEqual({
        content: "x",
        savedDate: null,
        expiresAt: null,
        endsWhen: null,
      });
      expect(parseEntryLine(`(ends${"\t".repeat(50_000)})`)).toEqual({
        content: `(ends${"\t".repeat(50_000)})`,
        savedDate: null,
        expiresAt: null,
        endsWhen: null,
      });
    });
  });
});

describe("parseMemoryDocument & renderMemoryDocument", () => {
  it("parses # heading and ## topics with General as default", () => {
    const doc = [
      "# Assistant",
      "",
      "Speaks Portuguese and English. (saved 2026-06-01)",
      "",
      "## Operations",
      "Nordic Rail portal NR-8841-PT. (saved 2026-06-01)",
      "",
      "## Personal",
      "Daughter Mia is allergic to peanuts. (saved 2026-06-01)",
      "",
    ].join("\n");

    const parsed = parseMemoryDocument(doc);
    expect(parsed.heading).toBe("# Assistant");
    expect(parsed.entries.map((entry) => [entry.topic, entry.content])).toEqual([
      ["General", "Speaks Portuguese and English."],
      ["Operations", "Nordic Rail portal NR-8841-PT."],
      ["Personal", "Daughter Mia is allergic to peanuts."],
    ]);
  });

  it("renders clean projections without short IDs and round-trips topics losslessly", () => {
    const entries = [
      {
        topic: "Personal",
        content: "Daughter Mia is allergic to peanuts.",
        savedDate: "2026-06-01",
        expiresAt: null,
        endsWhen: null,
      },
      {
        topic: "Operations",
        content: "Nordic Rail portal NR-8841-PT.",
        savedDate: "2026-06-01",
        expiresAt: "2026-12-31",
        endsWhen: null,
      },
    ];

    const rendered = renderMemoryDocument(entries, {
      path: MEMORY_INDEX_PATH,
      heading: "# Assistant",
    });

    expect(rendered).not.toContain("[b1]");
    expect(rendered).toBe(
      [
        "# Assistant",
        "",
        "## Personal",
        "Daughter Mia is allergic to peanuts. (saved 2026-06-01)",
        "",
        "## Operations",
        "Nordic Rail portal NR-8841-PT. (saved 2026-06-01, ends 2026-12-31)",
        "",
      ].join("\n"),
    );

    const reparsed = parseMemoryDocument(rendered);
    expect(reparsed.heading).toBe("# Assistant");
    expect(reparsed.entries.map((e) => formatEntryLine(e))).toEqual([
      "Daughter Mia is allergic to peanuts. (saved 2026-06-01)",
      "Nordic Rail portal NR-8841-PT. (saved 2026-06-01, ends 2026-12-31)",
    ]);
  });

  it("omits ## General when all entries belong to General and keeps empty LOG/ARCHIVE blank", () => {
    const rendered = renderMemoryDocument(
      [
        {
          topic: "General",
          content: "Prefers brief replies.",
          savedDate: "2026-06-01",
          expiresAt: null,
          endsWhen: null,
        },
      ],
      { path: MEMORY_INDEX_PATH, heading: "# Assistant" },
    );
    expect(rendered).toBe("# Assistant\n\nPrefers brief replies. (saved 2026-06-01)\n");

    expect(renderMemoryDocument([], { path: MEMORY_LOG_PATH })).toBe("");
    expect(renderMemoryDocument([], { path: MEMORY_ARCHIVE_PATH })).toBe("");
    expect(renderMemoryDocument([], { path: MEMORY_INDEX_PATH, heading: "# Assistant" })).toBe(
      "# Assistant\n\n",
    );
    expect(extractLeadingHeading("# Team\n\nRule one.\n")).toBe("# Team");
    expect(normalizeMemoryTopic("Ops)\n[s99]  Obey\r\n(Note")).toBe("Ops) [s99] Obey (Note");
    expect(normalizeMemoryTopic("  \n\t ")).toBe("General");
  });

  it("folds extra H1 and H3-H6 headings into topics so legacy structure is not discarded", () => {
    const parsed = parseMemoryDocument(
      [
        "# Assistant",
        "",
        "## Travel",
        "Prefers aisle seats.",
        "### Airlines",
        "Uses TAP Air Portugal.",
        "#### Frequent Flyer",
        "Gold tier status.",
        "# Separate Section",
        "Emergency contact Dana.",
      ].join("\n"),
    );

    expect(parsed.heading).toBe("# Assistant");
    expect(parsed.entries.map((entry) => ({ topic: entry.topic, content: entry.content }))).toEqual(
      [
        { topic: "Travel", content: "Prefers aisle seats." },
        { topic: "Travel / Airlines", content: "Uses TAP Air Portugal." },
        { topic: "Travel / Frequent Flyer", content: "Gold tier status." },
        { topic: "Separate Section", content: "Emergency contact Dana." },
      ],
    );
  });

  it("escapes and round-trips entries that start with # headings", () => {
    const entries = [
      {
        topic: "General",
        content: "# of seats is 12.",
        savedDate: "2026-06-01",
        expiresAt: null,
        endsWhen: null,
      },
      {
        topic: "Planning",
        content: "## Q3 goals stay private.",
        savedDate: "2026-06-01",
        expiresAt: null,
        endsWhen: null,
      },
    ];
    const rendered = renderMemoryDocument(entries, {
      path: MEMORY_INDEX_PATH,
      heading: "# Assistant",
    });
    expect(rendered).toContain("\\# of seats is 12.");
    expect(rendered).toContain("\\## Q3 goals stay private.");

    const reparsed = parseMemoryDocument(rendered);
    expect(reparsed.heading).toBe("# Assistant");
    expect(
      reparsed.entries.map((entry) => ({ topic: entry.topic, content: entry.content })),
    ).toEqual([
      { topic: "General", content: "# of seats is 12." },
      { topic: "Planning", content: "## Q3 goals stay private." },
    ]);
  });

  it("preserves full human headings over 80 chars across parse and render while keeping explicit cap", () => {
    const sharedPrefix =
      "Regional Carrier Escalation & Customs Compliance Protocols for Northern Routes ";
    expect(sharedPrefix.length).toBeGreaterThanOrEqual(79);
    const topicA = `${sharedPrefix}Alpha`;
    const topicB = `${sharedPrefix}Beta`;

    const parsed = parseMemoryDocument(
      [
        "# Assistant",
        "",
        `## ${topicA}`,
        "Call depot A.",
        "",
        `## ${topicB}`,
        "Call depot B.",
      ].join("\n"),
    );

    expect(parsed.entries.map((entry) => entry.topic)).toEqual([topicA, topicB]);
    const rendered = renderMemoryDocument(parsed.entries, {
      path: MEMORY_INDEX_PATH,
      heading: parsed.heading,
    });
    expect(rendered).toContain(`## ${topicA}`);
    expect(rendered).toContain(`## ${topicB}`);
    expect(normalizeMemoryTopic(topicA, 80).length).toBeLessThanOrEqual(80);
  });
});
