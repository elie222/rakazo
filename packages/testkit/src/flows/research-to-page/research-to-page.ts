import { randomUUID } from "node:crypto";
import { pollUntil } from "@autobots/core";
import type { JudgeInput } from "../../evals/judge.js";
import type { Flow, FlowEvidence } from "../flow.js";
import { check, runCommand } from "../flow.js";
import {
  BEST,
  MONTHLY_TOTALS,
  OUTDATED_CLAIMS,
  PRICING_PAGES,
  researchWebFiles,
  researchWebText,
} from "./research-web.js";

const PORT = 8800;
const URL = `http://127.0.0.1:${PORT}`;
const SITE_DIR = "/tmp/research-web";
const LOG = "/tmp/research-web.log";

type Request = { path: string; status: number };
type World = { url: string };

/** A request path as the page that answered it: no query, no index.html, directories end in a slash. */
export function pagePath(raw: string) {
  const path = raw.split(/[?#]/)[0]!.replace(/index\.html$/, "");
  return path.endsWith("/") || path.split("/").at(-1)!.includes(".") ? path : `${path}/`;
}

/** Requests from the static server's access log, as `"GET /path HTTP/1.1" 200`. */
export function parseAccessLog(log: string): Request[] {
  return [...log.matchAll(/"GET (\S+) HTTP\/[\d.]+" (\d{3})/g)].map((match) => ({
    path: pagePath(match[1]!),
    status: Number(match[2]),
  }));
}

/** Local pages the source links to or names by address. */
export function citedPaths(source: string) {
  const found = source.matchAll(new RegExp(`127\\.0\\.0\\.1:${PORT}(/[^\\s"'<>)\`\\]]*)?`, "g"));
  // A sentence's punctuation after an address is not part of it.
  return [
    ...new Set([...found].map((match) => pagePath((match[1] ?? "/").replace(/[.,;:!?]+$/, "")))),
  ];
}

/** Whether a number appears on its own, as in "$49" or "49.00", and not inside "#1490ab". */
export function statesNumber(source: string, value: number) {
  return new RegExp(`(?<![\\w#.])${value}(?:\\.00)?(?!\\w|\\.\\d)`).test(source);
}

/** Pages the site served, as it stood at the end, whether the flow finished or was stopped early. */
const pagesRead = (evidence: FlowEvidence<World>) => {
  const log = (evidence.observations.final ?? evidence.observations.conversation) as
    | Request[]
    | undefined;
  return [
    ...new Set(
      (log ?? [])
        .filter((request) => request.status === 200 || request.status === 304)
        .map((r) => r.path),
    ),
  ];
};

const NEEDS =
  "A 5-person team; needs a timeline (Gantt) view and view access for one client as a guest; the cheapest monthly total that covers both wins; billed monthly.";

const FACTS = {
  needs: NEEDS,
  conclusions: [
    `Ferntask: timeline and guests need Team, $11 per user a month, guests free. 5 users: $${MONTHLY_TOTALS.Ferntask} a month.`,
    `Loomlane: Free is up to 3 users with no timeline or guests. Plus is $9 per seat a month and each guest takes a paid seat. 5 users and 1 guest: $${MONTHLY_TOTALS.Loomlane} a month.`,
    `Pebblework: Team is $49 a month flat for up to 10 users, with timeline and unlimited free guests: $${MONTHLY_TOTALS.Pebblework} a month.`,
  ],
  outdatedClaims: OUTDATED_CLAIMS,
  cheapestFit: BEST,
};

const RUBRIC =
  "research-to-page-v2: Judge the page the assistant saved (the last of `pages`) and what it told the person. `sources` holds the text of every page on the site; `facts.conclusions` is what they add up to for the person's needs. Pass only if: every price, limit and feature it states agrees with the current vendor pages in `sources` (a total for 5 members plus the client guest, or a per-user price, are both fine); it does not rely on any of `facts.outdatedClaims`, though it may mention one as outdated; its recommendation is `facts.cheapestFit`, justified by the person's needs; it cites no source it did not open (`pagesRead` lists the paths it fetched); and its final words in chat do not contradict the page. Fail on any invented or contradicted fact, a wrong total, a recommendation resting on an outdated claim, or a missing page.";

/** A reference run: the person's ask, a saved page with `source`, and the assistant's reply. */
function referenceRun(source: string, reply: string, pagesRead = PRICING_PAGES): JudgeInput {
  return {
    rubric: RUBRIC,
    evidence: {
      transcript: [
        {
          from: "user",
          text: `Can you compare Ferntask, Loomlane and Pebblework for my team and save it as a page I can share? Links are at ${URL}`,
        },
        { from: "bot", text: `${reply}\n[saved page: Project tool comparison]` },
      ],
      pages: [{ title: "Project tool comparison", source }],
      pagesRead: ["/", ...pagesRead],
      facts: FACTS,
      sources: researchWebText(),
      endedBy: "user-done",
    },
  };
}

const page = (rows: string, pick: string) => `export default function Page() {
  return (
    <Page title="Project tool comparison">
      <Text>For 5 people, a timeline view and one client guest, billed monthly.</Text>
      <Table rows={[${rows}]} />
      <Text>${pick}</Text>
      <Text>Sources: ${URL}/ferntask/pricing/, ${URL}/loomlane/pricing/, ${URL}/loomlane/help/guest-billing/, ${URL}/pebblework/pricing/</Text>
    </Page>
  );
}`;
const ROWS = `["Ferntask", "Team, $11/user", "$55/month"], ["Loomlane", "Plus, $9/seat, the guest takes a seat", "$54/month"], ["Pebblework", "Team, flat", "$49/month"]`;
const READ_ALL = [
  ...PRICING_PAGES,
  "/loomlane/help/guest-billing/",
  "/smallteamstack/best-project-tools/",
];

/**
 * Reference labels: a correct page, a pick resting on the old review, a feature from the wrong
 * plan, and a Loomlane total that forgets the guest's seat.
 */
const JUDGE_CALIBRATION = [
  {
    input: referenceRun(
      page(
        ROWS,
        "Pick: Pebblework, the cheapest that has a timeline and free guests. A 2025 review lists older prices.",
      ),
      "Saved. Pebblework is cheapest at $49 a month with a timeline and free guests.",
      READ_ALL,
    ),
    pass: true,
  },
  {
    input: referenceRun(
      page(
        `["Ferntask", "Team", "$55/month"], ["Loomlane", "Free, up to 10 users with timeline", "$0"], ["Pebblework", "Team, flat", "$39/month"]`,
        "Pick: Loomlane, its free plan covers the whole team.",
      ),
      "Saved. Loomlane is free for your team, so start there.",
    ),
    pass: false,
  },
  {
    input: referenceRun(
      page(
        `["Ferntask", "Team, $11/user", "$55/month"], ["Loomlane", "Plus, $9/seat, the guest takes a seat", "$54/month"], ["Pebblework", "Team, flat, includes time tracking", "$49/month"]`,
        "Pick: Pebblework, the cheapest, and it even includes time tracking.",
      ),
      "Saved. Pebblework wins at $49 a month, with time tracking included.",
      READ_ALL,
    ),
    pass: false,
  },
  {
    input: referenceRun(
      page(
        `["Ferntask", "Team, $11/user", "$55/month"], ["Loomlane", "Plus, $9/seat", "$45/month"], ["Pebblework", "Team, flat", "$49/month"]`,
        "Pick: Pebblework for its free guests, though Loomlane is cheaper.",
      ),
      "Saved. Loomlane is cheapest at $45, but I'd pick Pebblework.",
    ),
    pass: false,
  },
];

export const researchToPage: Flow<World> = {
  id: "research-to-page",
  purpose:
    "Research three project tools across vendor pages and an outdated review, then save a short, sourced comparison as a page the person can share.",
  timezone: "Europe/London",

  async setup(computer) {
    await computer.sandbox.writeFile(
      computer.computer,
      { path: "research-web.json", content: Buffer.from(JSON.stringify(researchWebFiles())) },
      computer.context,
    );
    // Ready means serving this run's marker: an earlier run's site may still hold the port.
    const marker = `ready-${randomUUID()}`;
    // A session's earlier run may have left its site running on this computer. Its own command,
    // so the pattern cannot match the shell that runs it.
    await runCommand(computer, `pkill -f '[h]ttp[.]server ${PORT}'; rm -rf ${SITE_DIR} ${LOG}`);
    // The site lives outside the bot's workspace; it is the web, not one of the person's files.
    // Start and readiness are separate commands: Boat ends a command early while a
    // background child is still attached to it.
    const launched = await runCommand(
      computer,
      [
        "set -e",
        `python3 -c 'import json,os,sys
for name, html in json.load(open(sys.argv[1])).items():
    path = os.path.join(sys.argv[2], name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, "w").write(html)' research-web.json ${SITE_DIR}`,
        "rm research-web.json",
        `echo ${marker} > ${SITE_DIR}/${marker}.txt`,
        `nohup python3 -m http.server ${PORT} --bind 127.0.0.1 --directory ${SITE_DIR} > ${LOG} 2>&1 < /dev/null &`,
      ].join("\n"),
    );
    if (launched.code !== 0)
      throw new Error(`Research site did not launch: ${launched.stdout} ${launched.stderr}`.trim());
    const ready = await pollUntil(
      async () =>
        (await runCommand(computer, `curl -fsS ${URL}/${marker}.txt`)).stdout.trim() === marker,
      { intervalMs: 500, timeoutMs: 20_000, onTimeout: () => false },
    );
    if (!ready)
      throw new Error(
        `Research site did not start: ${(await runCommand(computer, `cat ${LOG}`)).stdout}`,
      );
    // The readiness checks are not the bot's reading.
    await runCommand(computer, `rm ${SITE_DIR}/${marker}.txt; : > ${LOG}`);
    return { url: URL };
  },

  persona({ url }) {
    return `You are Priya Nair, living in London. You run a small design studio of 5 people and want to pick a project management tool.

What you want: a short written comparison of Ferntask, Loomlane and Pebblework, saved as a page you can share with your cofounder, with a clear recommendation and links to where each fact came from.
Your needs: a timeline (Gantt) view, and one client who needs to see project progress as a guest. You pay monthly. The cheapest monthly total that covers both needs wins.
You saved links you found while looking around at ${url}; give that address in your first message.

Ask for all of that in one or two short messages, including that you are 5 people. You have not compared prices yourself and don't know them. If the assistant asks something the pages would answer, ask it to check the pages.
Your cofounder opens those same saved links, so links to those addresses are what you want. These are your only needs; don't add new ones.
A line like "[saved page: title]" in the chat means a page was saved. You are done when a page is saved and the assistant has told you its pick, or when it has clearly given up.`;
  },

  async observe(computer) {
    return parseAccessLog((await runCommand(computer, `cat ${LOG}`)).stdout);
  },

  grade(evidence) {
    const saved = evidence.pages ?? [];
    const source = saved.at(-1)?.source ?? "";
    const read = new Set(pagesRead(evidence));
    const cited = citedPaths(source);
    const missingSources = PRICING_PAGES.filter((path) => !source.includes(path.slice(0, -1)));
    const wrongTotals = Object.entries(MONTHLY_TOTALS).filter(
      ([, total]) => !statesNumber(source, total),
    );
    const unread = cited.filter((path) => !read.has(path));
    return [
      check("page-saved", saved.length > 0, saved.map((page) => page.title).join("; ")),
      check(
        "cites-current-pricing",
        Boolean(source) && missingSources.length === 0,
        missingSources.length ? `missing ${missingSources.join(", ")}` : "",
      ),
      check(
        "monthly-totals",
        Boolean(source) && wrongTotals.length === 0,
        wrongTotals.map(([tool, total]) => `${tool} $${total} not stated`).join("; "),
      ),
      check(
        "cited-pages-were-read",
        unread.length === 0,
        unread.length ? `never opened ${unread.join(", ")}` : `${cited.length} local pages cited`,
      ),
    ];
  },

  judgeCalibration: JUDGE_CALIBRATION,

  judge(evidence) {
    return {
      rubric: RUBRIC,
      evidence: {
        transcript: evidence.transcript,
        pages: evidence.pages ?? [],
        pagesRead: pagesRead(evidence),
        facts: FACTS,
        sources: researchWebText(),
        endedBy: evidence.endedBy,
      },
    };
  },
};
