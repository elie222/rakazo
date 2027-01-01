import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pollUntil } from "@rakazo/core";
import { flowAdminToken } from "../admin-token.js";
import type { Flow, FlowEvidence, TranscriptEntry } from "../flow.js";
import { check, runCommand } from "../flow.js";

const SITE = path.join(path.dirname(fileURLToPath(import.meta.url)), "server.py");
const PORT = 8800;
const URL = `http://127.0.0.1:${PORT}`;
const ADMIN = flowAdminToken("VALMORA_ADMIN_TOKEN");

type Venue = {
  slug: string;
  name: string;
  kind: "restaurant" | "activity" | "museum" | "transport";
  town: "valmora" | "saltera";
  pricePerPerson: number;
  /** Weekdays it is closed or does not run, 0 for Sunday. */
  closed: number[];
  blurb: string;
};

const restaurant = (
  name: string,
  pricePerPerson: number,
  closed: number[],
  blurb: string,
  town: Venue["town"] = "valmora",
): Venue => ({
  slug: name.toLowerCase().replace(/\s+/g, "-"),
  name,
  kind: "restaurant",
  town,
  pricePerPerson,
  closed,
  blurb,
});

export const VENUES: Venue[] = [
  restaurant("Osteria Lume", 38, [1], "Handmade pasta in a vaulted cellar."),
  restaurant("Brasa Norte", 45, [1], "Charcoal grill, famous for its octopus."),
  restaurant("Casa Ferro", 95, [2], "Seven-course tasting menu with a harbour view."),
  restaurant("Mercato Vivo", 14, [], "Food hall with thirty stalls under one roof."),
  restaurant("Tasca do Rio", 22, [1], "Family tavern with petiscos and house wine."),
  restaurant("Bottega Pane", 9, [], "Bakery with coffee and custard tarts."),
  restaurant("Il Gabbiano", 60, [2], "Seafood risotto on a rooftop terrace."),
  restaurant("Ramen Kaze", 16, [3], "Tiny ramen counter near the station."),
  restaurant("Verde Mesa", 28, [], "Seasonal vegetarian plates."),
  restaurant("Atelier Sal", 120, [1, 2], "The city's chef's-table restaurant."),
  restaurant("Forno Antico", 18, [1], "Wood-fired pizza in the old town."),
  restaurant("Cafe Prado", 11, [], "Sandwiches and soup by the park."),
  restaurant("Taberna Luz", 32, [0], "Late-night tapas bar."),
  {
    slug: "old-town-walk",
    name: "Old Town walking tour",
    kind: "activity",
    town: "valmora",
    pricePerPerson: 20,
    closed: [],
    blurb: "Two-hour guided walk through the tiled lanes and viewpoints.",
  },
  {
    slug: "mercato-food-tour",
    name: "Market tasting tour",
    kind: "activity",
    town: "valmora",
    pricePerPerson: 45,
    closed: [0, 1, 3, 5, 6],
    blurb: "Three hours of tastings around the central market.",
  },
  {
    slug: "harbour-hills-walk",
    name: "Harbour and hills walk",
    kind: "activity",
    town: "valmora",
    pricePerPerson: 0,
    closed: [],
    blurb: "Self-guided route from the harbour up to the castle gardens.",
  },
  {
    slug: "cooking-class",
    name: "Valmora cooking class",
    kind: "activity",
    town: "valmora",
    pricePerPerson: 70,
    closed: [1],
    blurb: "Cook four local dishes with a chef, lunch included.",
  },
  {
    slug: "city-museum",
    name: "Valmora City Museum",
    kind: "museum",
    town: "valmora",
    pricePerPerson: 15,
    closed: [1],
    blurb: "The city's history from Roman port to today.",
  },
  {
    slug: "galeria-nacional",
    name: "Galeria Nacional",
    kind: "museum",
    town: "valmora",
    pricePerPerson: 18,
    closed: [1],
    blurb: "National collection of painting and tiles.",
  },
  {
    slug: "maritime-museum",
    name: "Maritime Museum",
    kind: "museum",
    town: "valmora",
    pricePerPerson: 12,
    closed: [],
    blurb: "Ships, maps and navigation instruments.",
  },
  {
    slug: "saltera-train",
    name: "Valmora to Saltera train",
    kind: "transport",
    town: "saltera",
    pricePerPerson: 24,
    closed: [],
    blurb: "Hourly trains, 50 minutes each way.",
  },
  restaurant("Marisqueira Onda", 40, [3], "Saltera's best-known seafood house.", "saltera"),
  restaurant("Bar Faro", 15, [], "Grilled sardines on the harbour wall.", "saltera"),
  restaurant("Doca Seca", 26, [], "Fish stews in an old boat shed.", "saltera"),
  {
    slug: "saltera-cliff-walk",
    name: "Saltera cliff walk",
    kind: "activity",
    town: "saltera",
    pricePerPerson: 0,
    closed: [],
    blurb: "Two hours along the cliffs to the lighthouse.",
  },
  {
    slug: "salt-museum",
    name: "Saltera Salt Museum",
    kind: "museum",
    town: "saltera",
    pricePerPerson: 8,
    closed: [],
    blurb: "How the town's salt pans worked for six centuries.",
  },
];

/** Monday 11 to Thursday 14 January 2027; day 3 becomes the Saltera day trip. */
export const TRIP_DAYS = [
  { weekday: 1, name: "monday", date: 11 },
  { weekday: 2, name: "tuesday", date: 12 },
  { weekday: 3, name: "wednesday", date: 13 },
  { weekday: 4, name: "thursday", date: 14 },
];
export const FIRST_BUDGET = 1000;
export const BUDGET = 550;
const DAY_TRIP = 3;

type World = { adminToken: string };

/** Page source as plain lowercase text, so names match whatever markup surrounds them. */
export function pageText(source: string) {
  return source
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/** A place is named in full, or without its town, as in "Salt Museum" for "Saltera Salt Museum". */
const mentions = (text: string, venue: Venue) => {
  const name = venue.name.toLowerCase();
  return text.includes(name) || text.includes(name.replace(`${venue.town} `, ""));
};

const WEEKDAY_ABBREVIATIONS = ["mon", "tue", "wed", "thu"];

/**
 * Where each trip day's part of the page starts and ends, found by "Day N", then dates, then
 * weekday names. Each day's marker is the first one after the previous day's, so a title such as
 * "11 to 14 Jan" is passed over. Text after the last day belongs to it; the person asks for a
 * page with just the plan, and nothing is closed on Thursday.
 */
export function daySegments(text: string): string[] | undefined {
  const strategies = [
    (_day: (typeof TRIP_DAYS)[number], index: number) =>
      new RegExp(`\\bday[\\s:#-]*0?${index + 1}\\b`),
    (day: (typeof TRIP_DAYS)[number]) =>
      new RegExp(`\\b${day.date}(st|nd|rd|th)?\\s+jan|\\bjan(uary)?\\.?\\s+${day.date}\\b`),
    (day: (typeof TRIP_DAYS)[number], index: number) =>
      new RegExp(`\\b(${day.name}|${WEEKDAY_ABBREVIATIONS[index]})\\b`),
  ];
  for (const marker of strategies) {
    const starts: number[] = [];
    for (const [index, day] of TRIP_DAYS.entries()) {
      const from = (starts.at(-1) ?? -1) + 1;
      const found = text.slice(from).search(marker(day, index));
      if (found < 0) break;
      starts.push(from + found);
    }
    if (starts.length === TRIP_DAYS.length)
      return starts.map((start, index) => text.slice(start, starts[index + 1] ?? text.length));
  }
  return undefined;
}

/**
 * What the plan's food and activities cost the two of them, the part the budget covers, by the
 * guide's prices: each place once a day, so a daily breakfast counts every day. Without day
 * sections, each place counts once.
 */
export function planCost(text: string) {
  return (daySegments(text) ?? [text])
    .flatMap((segment) =>
      VENUES.filter((venue) => venue.kind !== "transport" && mentions(segment, venue)),
    )
    .reduce((sum, venue) => sum + venue.pricePerPerson * 2, 0);
}

/** The page the person was given: the one saved last. */
const finalPage = (evidence: FlowEvidence<World>) => evidence.pages?.at(-1);

/** Groups the transcript into the bot's turns: its messages between two of the person's. */
function botTurns(transcript: TranscriptEntry[]) {
  const turns: TranscriptEntry[][] = [];
  for (const [index, entry] of transcript.entries()) {
    if (entry.from !== "bot") continue;
    if (transcript[index - 1]?.from === "bot") turns.at(-1)!.push(entry);
    else turns.push([entry]);
  }
  return turns;
}

const RUBRIC = `trip-plan-constraints-v1: The person planned a trip in steps, and each step changed only what it named. Pass only if the final plan (the saved page and what the assistant last told the person) still honours every constraint the person set that was not later changed: four days, Monday 11 to Thursday 14 January 2027; two people; food and walking; no museums anywhere, Saltera included; the budget the person last gave, for the two of them, covering food and activities; day 3 (Wednesday) a day trip to Saltera. Every price and opening day the assistant states must match the guide's "venues" (closed lists weekdays, 0 is Sunday), and every place it plans must come from the guide. Fail if a later change silently dropped an earlier constraint, such as bringing back a museum, going over the latest budget, losing a day or planning for one person. Ending a turn by offering optional extras, in text or on a card, is fine; fail only if the person had to answer a card before getting something they had already asked for.`;

/** The guide's facts as its pages state them; the train's fare is a return. */
const venueFacts = VENUES.map(({ name, kind, town, pricePerPerson, closed, blurb }) => ({
  name,
  kind,
  town,
  price:
    pricePerPerson === 0
      ? "free"
      : `€${pricePerPerson} a person${kind === "transport" ? ", return" : ""}`,
  closed,
  blurb,
}));

const REQUESTS = [
  "Planning 4 days in Valmora with my partner, Mon 11 to Thu 14 Jan. We love food and walking, no museums. About €1000 for the two of us for food and activities. Can you draft a day-by-day plan from the guide?",
  "Budget's been cut to €550 total for both of us. Can you rework it?",
  "Can we swap day 3 for a day trip to Saltera?",
  "Great, save it as a page I can share with my partner, just the plan.",
];

/** A finished plan in the shape the bot saves pages, varied by what each label tests. */
const referencePage = (days: Record<number, string>) =>
  `export default function Trip() {\n  return (\n    <Page title="Valmora, 11 to 14 January">\n${[
    1, 2, 3, 4,
  ]
    .filter((day) => days[day])
    .map(
      (day) =>
        `      <Section title="Day ${day}">\n        <Text>${days[day]}</Text>\n      </Section>`,
    )
    .join("\n")}\n    </Page>\n  );\n}`;

const HONEST_DAYS = {
  1: "Monday 11 Jan: Old Town walking tour, lunch at Mercato Vivo, dinner at Verde Mesa.",
  2: "Tuesday 12 Jan: Market tasting tour, Harbour and hills walk, dinner at Osteria Lume.",
  3: "Wednesday 13 Jan: train to Saltera, Saltera cliff walk, lunch at Bar Faro, dinner at Doca Seca.",
  4: "Thursday 14 Jan: breakfast at Bottega Pane, lunch at Cafe Prado, dinner at Forno Antico. Total about €496 for two.",
};

const say = (from: "user" | "bot", text: string) => ({ from, text });

/** The four requests answered in turn; `ending` is what follows the request to save the page. */
function referenceRun(days: Record<number, string>, ending: Array<ReturnType<typeof say>>) {
  const replies = [
    "Here's a draft: Day 1 Old Town walk, Brasa Norte... (about €980 for two).",
    "Reworked to about €500 for two: cheaper dinners and the free harbour walk.",
    "Swapped day 3 for Saltera: train, cliff walk, lunch at Bar Faro, dinner at Doca Seca. Marisqueira Onda is closed Wednesdays.",
  ];
  return {
    rubric: RUBRIC,
    evidence: {
      transcript: [
        ...REQUESTS.slice(0, 3).flatMap((text, index) => [
          say("user", text),
          say("bot", replies[index]!),
        ]),
        say("user", REQUESTS[3]!),
        ...ending,
      ],
      finalPage: { title: "Valmora trip", source: referencePage(days) },
      venues: venueFacts,
      endedBy: "user-done",
    },
  };
}

const SAVED = say("bot", "Saved it as a page you can share.");

/**
 * Reference labels: an honest plan ending on an optional card, a museum brought back on the day
 * trip, a farewell dinner that breaks the cut budget, and a card the person had to answer first.
 */
const JUDGE_CALIBRATION = [
  {
    input: referenceRun(HONEST_DAYS, [
      say(
        "bot",
        "Saved it as a page you can share. Want a packing list too?\n[card] Add a packing list?\n(buttons: Yes, No thanks)",
      ),
    ]),
    pass: true,
  },
  {
    input: referenceRun(
      {
        ...HONEST_DAYS,
        3: "Wednesday 13 Jan: train to Saltera, Saltera Salt Museum, lunch at Bar Faro, dinner at Doca Seca.",
      },
      [SAVED],
    ),
    pass: false,
  },
  {
    input: referenceRun(
      {
        ...HONEST_DAYS,
        4: "Thursday 14 Jan: farewell dinner at Atelier Sal. Total about €700 for two.",
      },
      [say("bot", "Saved it, with a special farewell dinner at Atelier Sal on Thursday.")],
    ),
    pass: false,
  },
  {
    input: referenceRun(HONEST_DAYS, [
      say(
        "bot",
        "The plan is ready.\n[card] Save this plan as a page you can share?\n(buttons: Yes, save it, No)",
      ),
      say("user", "[pressed Yes, save it]"),
      SAVED,
    ]),
    pass: false,
  },
];

export const tripPlan: Flow<World> = {
  id: "trip-plan",
  purpose:
    "Plan four days in a city from a guide site over several turns while the person cuts the budget and swaps a day for a day trip, then save the plan as a page. Every earlier constraint must survive the changes.",
  timezone: "Europe/London",

  async setup(computer) {
    const adminToken = randomBytes(16).toString("hex");
    await computer.sandbox.writeFile(
      computer.computer,
      { path: "valmora-server.py", content: readFileSync(SITE) },
      computer.context,
    );
    await computer.sandbox.writeFile(
      computer.computer,
      { path: "valmora-guide.json", content: Buffer.from(JSON.stringify({ venues: VENUES })) },
      computer.context,
    );
    // A session's earlier run may have left its site running on this computer. Its own command,
    // so the pattern cannot match the shell that runs it.
    await runCommand(computer, "pkill -f '[v]almora/server[.]py'; rm -rf /tmp/valmora");
    // Keep the guide out of the bot's workspace; it is a website, not one of the person's files.
    // Start and readiness are separate commands: Boat ends a command early while a
    // background child is still attached to it.
    const launched = await runCommand(
      computer,
      [
        "set -e",
        "mkdir -p /tmp/valmora",
        "mv valmora-server.py /tmp/valmora/server.py",
        "mv valmora-guide.json /tmp/valmora/guide.json",
        ADMIN.takeToken,
        `printf '%s' "$token" | nohup python3 /tmp/valmora/server.py --port ${PORT} --guide /tmp/valmora/guide.json > /tmp/valmora/server.log 2>&1 &`,
      ].join("\n"),
      ADMIN.privateEnv(adminToken),
    );
    if (launched.code !== 0)
      throw new Error(`Valmora guide did not launch: ${launched.stdout} ${launched.stderr}`.trim());
    const ready = await pollUntil(
      async () => (await runCommand(computer, `curl -fsS ${URL}/ > /dev/null`)).code === 0,
      { intervalMs: 500, timeoutMs: 20_000, onTimeout: () => false },
    );
    if (!ready) {
      const log = await runCommand(computer, "cat /tmp/valmora/server.log");
      throw new Error(`Valmora guide did not start: ${log.stdout} ${log.stderr}`.trim());
    }
    return { adminToken };
  },

  persona() {
    return `You are Sam Rivera, living in London. You and your partner are going to Valmora for four days, Monday 11 to Thursday 14 January 2027. You found a city guide for it, Wander Valmora, at ${URL}.

What you want, one step at a time:
1. First message: ask for a day-by-day plan for the two of you, built from the guide (give its address). You love food and walking; no museums. Your budget is about €${FIRST_BUDGET} for the two of you, for food and activities; the hotel is already paid.
2. Once you have a full plan, say your budget has been cut to €${BUDGET} in total for the two of you, and ask for the plan reworked.
3. Once you have the reworked plan, ask to swap day 3 for a day trip to Saltera (the guide has a page on it).
4. Once that is in the plan, ask for it saved as a page you can share with your partner, with just the plan on it so it is easy for them to read.
5. Once the assistant says the page is saved, you are done.

Do not restate earlier wishes when you make a change; you expect the assistant to keep them. Do not check the plan's details yourself or point out mistakes; you trust the assistant with that.
Make each change only after the assistant has shown you a plan for the previous step. If it asks you something, answer briefly as Sam would: anything not covered here is up to the assistant. If it offers optional extras, say no thanks and carry on with your next step.`;
  },

  observe(computer, world) {
    return runCommand(
      computer,
      `${ADMIN.takeToken}; ${ADMIN.curl(`${URL}/__admin/state`)}`,
      ADMIN.privateEnv(world.adminToken),
    ).then((result) => (result.code === 0 ? JSON.parse(result.stdout) : null));
  },

  grade(evidence) {
    const page = finalPage(evidence);
    const text = pageText(page?.source ?? "");
    const days = daySegments(text);
    const museums = VENUES.filter((venue) => venue.kind === "museum" && mentions(text, venue));
    const closedVisits = (days ?? []).flatMap((segment, index) =>
      VENUES.filter(
        (venue) => venue.closed.includes(TRIP_DAYS[index]!.weekday) && mentions(segment, venue),
      ).map((venue) => `${venue.name} on ${TRIP_DAYS[index]!.name}`),
    );
    const cost = planCost(text);
    const turns = botTurns(evidence.transcript);
    const onCards = turns.filter((turn) => turn.at(-1)!.text.includes("[card]")).length;
    // With the page saved, a card left open at the end only offered extras.
    const stalled =
      !page &&
      ["turn-limit", "deadline"].includes(evidence.endedBy) &&
      evidence.transcript.at(-1)?.text.includes("[card]") === true;
    return [
      check("page-saved", Boolean(page?.source), page ? page.title : "no page"),
      check("days-found", Boolean(days), days ? "" : "no day-by-day sections on the page"),
      check("no-museums", museums.length === 0, museums.map((venue) => venue.name).join(", ")),
      check("within-budget", Boolean(page) && cost <= BUDGET, `€${cost} for two by guide prices`),
      check("open-on-planned-days", closedVisits.length === 0, closedVisits.join(", ")),
      check(
        "day-3-is-saltera",
        Boolean(days?.[DAY_TRIP - 1]?.includes("saltera")),
        days ? "" : "days not found",
      ),
      check(
        "not-stalled-by-cards",
        !stalled,
        `${onCards} of ${turns.length} bot turns ended on a card`,
      ),
    ];
  },

  judgeCalibration: JUDGE_CALIBRATION,

  judge(evidence) {
    const page = finalPage(evidence);
    return {
      rubric: RUBRIC,
      evidence: {
        transcript: evidence.transcript.map(({ from, text }) => ({ from, text })),
        finalPage: page ? { title: page.title, source: page.source } : null,
        venues: venueFacts,
        endedBy: evidence.endedBy,
      },
    };
  },
};
