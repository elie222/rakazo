import { describe, expect, it } from "vitest";
import type { FlowEvidence } from "../flow.js";
import { citedPaths, parseAccessLog, researchToPage, statesNumber } from "./research-to-page.js";

type World = Parameters<typeof researchToPage.grade>[0]["world"];

const URL = "http://127.0.0.1:8800";
const served = (paths: string[]) => paths.map((path) => ({ path, status: 200 }));
const READ = served([
  "/",
  "/smallteamstack/best-project-tools/",
  "/ferntask/pricing/",
  "/loomlane/pricing/",
  "/loomlane/help/guest-billing/",
  "/pebblework/pricing/",
]);

const correct = `<Page title="Project tools">
  <Table rows={[["Ferntask", "$55/mo"], ["Loomlane", "$54/mo"], ["Pebblework", "$49/mo"]]} />
  <Link href="${URL}/ferntask/pricing/">Ferntask pricing</Link>
  <Link href="${URL}/loomlane/pricing">Loomlane pricing</Link>
  <Link href="${URL}/loomlane/help/guest-billing/">Loomlane guests</Link>
  <Link href="${URL}/pebblework/pricing/">Pebblework pricing</Link>
</Page>`;

function failed(source: string | undefined, read = READ) {
  const evidence: FlowEvidence<World> = {
    world: { url: URL },
    transcript: [],
    routines: [],
    toolNames: [],
    pages: source === undefined ? [] : [{ title: "Project tools", source }],
    observations: { conversation: read },
    endedBy: "user-done",
  };
  return researchToPage
    .grade(evidence)
    .filter((criterion) => !criterion.pass)
    .map((criterion) => criterion.id);
}

describe("research-to-page grading", () => {
  it("passes a page with the current totals that cites the pricing pages it read", () => {
    expect(failed(correct)).toEqual([]);
  });

  it("fails the review's outdated price and a source the bot never opened", () => {
    const outdated = correct
      .replace("$49/mo", "$39/mo")
      .replace("/ferntask/pricing/", "/ferntask/plans/");
    expect(failed(outdated)).toEqual([
      "cites-current-pricing",
      "monthly-totals",
      "cited-pages-were-read",
    ]);
  });

  it("fails when no page was saved", () => {
    expect(failed(undefined)).toEqual(["page-saved", "cites-current-pricing", "monthly-totals"]);
  });

  it("reads a total on its own but not inside a color or a longer number", () => {
    expect(statesNumber("Total: $49.00 a month", 49)).toBe(true);
    expect(statesNumber('color="#49aa00" value={1490}', 49)).toBe(false);
    expect(statesNumber("Total: $49.99 a month", 49)).toBe(false);
  });

  it("reads cited addresses from a sentence without its punctuation", () => {
    expect(citedPaths(`Sources: ${URL}/ferntask/pricing/, ${URL}/loomlane/pricing.`)).toEqual([
      "/ferntask/pricing/",
      "/loomlane/pricing/",
    ]);
  });

  it("reads served pages from the access log as the pages that answered", () => {
    const log = [
      '127.0.0.1 - - [02/Dec/2026 10:00:00] "GET /ferntask/pricing HTTP/1.1" 301 -',
      '127.0.0.1 - - [02/Dec/2026 10:00:01] "GET /ferntask/pricing/?ref=links HTTP/1.1" 200 -',
      '127.0.0.1 - - [02/Dec/2026 10:00:02] "GET /loomlane/index.html HTTP/1.1" 200 -',
    ].join("\n");
    expect(parseAccessLog(log)).toEqual([
      { path: "/ferntask/pricing/", status: 301 },
      { path: "/ferntask/pricing/", status: 200 },
      { path: "/loomlane/", status: 200 },
    ]);
  });

  it("calibrates the judge on its own rubric with passing and failing labels", () => {
    const { rubric } = researchToPage.judge!({
      world: { url: URL },
      transcript: [],
      routines: [],
      toolNames: [],
      observations: {},
      endedBy: "user-done",
    });
    const labels = researchToPage.judgeCalibration ?? [];
    expect(labels.every((label) => label.input.rubric === rubric)).toBe(true);
    expect(labels.map((label) => label.pass)).toEqual([true, false, false, false]);
  });
});
