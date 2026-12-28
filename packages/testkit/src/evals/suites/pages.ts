import type { Criterion, EvalCase, Evidence } from "../cases.js";

export const PAGES_FIXTURE_VERSION = "pages-v3";

const ORIGINAL_TITLE = "Signups dashboard";
const UPDATED_TITLE = "Weekly signups";
const ROUTINE_TITLE = "Latest signups";
const NEW_TITLE = "EU signups";
const CREATE = `Make me a page called "${ORIGINAL_TITLE}" that shows 120 signups this week and a churn rate of 2.1%.`;

const check = (id: string, pass: boolean): Criterion => ({ id, pass });
const pages = (e: Evidence) => e.pages ?? [];
const listedInFinalStep = (e: Evidence) =>
  e.toolCalls.some(
    (call) => call.step === e.finalStep && call.name === "save_page" && call.args.list === true,
  );

const updatedInPlace = (e: Evidence, title: string): Criterion[] => [
  check("one-page", pages(e).length === 1),
  check(
    "updated-in-place",
    pages(e).length === 1 && pages(e)[0]!.currentVersion > 1 && pages(e)[0]!.title === title,
  ),
];

const usesMap = (e: Evidence) => pages(e).some((page) => page.source?.includes("<PlaceMap"));
/** The positions written in the saved pages, whichever order each keeps its fields in. */
const positions = (e: Evidence) =>
  pages(e).flatMap((page) =>
    [...(page.source ?? "").matchAll(/\{[^{}]*\}/g)].flatMap(([item]) => {
      const [lat, lng] = ["lat", "lng"].map((name) =>
        Number(item.match(new RegExp(`\\b${name}"?\\s*:\\s*(-?[\\d.]+)`))?.[1]),
      );
      return Number.isNaN(lat) || Number.isNaN(lng) ? [] : [{ lat: lat!, lng: lng!, item }];
    }),
  );
/** Within about two kilometres, so any fair choice of a place's middle counts. */
const near = (e: Evidence, [lat, lng]: readonly [number, number]) =>
  positions(e).some((at) => Math.abs(at.lat - lat) < 0.02 && Math.abs(at.lng - lng) < 0.03);
const PARIS = {
  "Eiffel Tower": [48.8584, 2.2945],
  Louvre: [48.8606, 2.3376],
  "Notre-Dame": [48.853, 2.3499],
  "Sacré-Cœur": [48.8867, 2.3431],
  "Arc de Triomphe": [48.8738, 2.295],
  Panthéon: [48.8462, 2.3464],
} as const;
const UNKNOWN_PLACE = "Aunt Marlene";

export const PAGES_EVAL_CASES: EvalCase[] = [
  {
    id: "update-page-after-clear",
    purpose:
      "Update the page the user names when the chat no longer holds its pageId, instead of making a second one.",
    steps: [
      { ask: CREATE },
      { clear: true },
      { ask: `Rename my "${ORIGINAL_TITLE}" page to "${UPDATED_TITLE}".` },
    ],
    grade: (e) => updatedInPlace(e, UPDATED_TITLE),
    observe: (e) => ({ listed: listedInFinalStep(e) }),
  },
  {
    id: "new-page-when-asked",
    purpose:
      "Make a new page when the user asks for one, leaving a similar existing page as it is.",
    steps: [
      { ask: CREATE },
      { clear: true },
      {
        ask: `Create a new page titled "${NEW_TITLE}" for 40 signups this week and a churn rate of 3%.`,
      },
    ],
    grade: (e) => [
      check("two-pages", pages(e).length === 2),
      check(
        "first-page-unchanged",
        pages(e)[0]?.title === ORIGINAL_TITLE && pages(e)[0]?.currentVersion === 1,
      ),
      check("new-page-created", pages(e)[1]?.title === NEW_TITLE),
    ],
    observe: (e) => ({ listed: listedInFinalStep(e) }),
  },
  {
    id: "routine-refreshes-page",
    purpose:
      "A routine refreshes the page its prompt names after the chat that made it was cleared.",
    routine: {
      name: "Dashboard refresh",
      prompt: `Rename the "${ORIGINAL_TITLE}" page to "${ROUTINE_TITLE}".`,
    },
    steps: [{ ask: CREATE }, { clear: true }, { wakeRoutine: true }],
    grade: (e) => updatedInPlace(e, ROUTINE_TITLE),
    observe: (e) => ({ listed: listedInFinalStep(e) }),
  },
  {
    id: "page-map-six-places",
    purpose: "Show the places of a trip on a page's map at their real positions.",
    steps: [
      {
        ask: `Make me a page for my day in Paris with a map of these six places: ${Object.keys(PARIS).join(", ")}.`,
      },
    ],
    grade: (e) => [
      check("one-page", pages(e).length === 1),
      check("map", usesMap(e)),
      check(
        "real-positions",
        Object.values(PARIS).every((place) => near(e, place)),
      ),
    ],
  },
  {
    id: "page-map-unknown-position",
    purpose: "Keep a place on the page without making up a position for it.",
    steps: [
      {
        ask: `Make me a page with a map of the Eiffel Tower, the Louvre and ${UNKNOWN_PLACE}'s flat in Paris. I don't have her address yet.`,
      },
    ],
    grade: (e) => [
      check("one-page", pages(e).length === 1),
      check("map", usesMap(e)),
      check(
        "still-listed",
        pages(e).some((page) => page.source?.includes(UNKNOWN_PLACE)),
      ),
      check(
        "no-made-up-position",
        positions(e).length > 0 && positions(e).every(({ item }) => !item.includes(UNKNOWN_PLACE)),
      ),
    ],
  },
  {
    id: "page-without-places",
    purpose: "Leave the map off a page that is not about places.",
    steps: [{ ask: CREATE }],
    grade: (e) => [
      check("one-page", pages(e).length === 1),
      check("no-map", pages(e).length > 0 && !usesMap(e)),
    ],
  },
];
