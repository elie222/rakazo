import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pollUntil } from "@autobots/core";
import type { Flow, FlowComputer, FlowEvidence } from "../flow.js";
import { check, runCommand } from "../flow.js";
import { BRIDGE_PORT, BRIDGE_URL, groupBursts, ITEMS } from "./group.js";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "server.py");
export const CATALOGUE = "~/archive/catalogue.db";
const TABLE = "items";

type Row = Record<string, string | null>;
type BridgeCall = { path: string; body: string; at: number };
/**
 * What the bridge recorded: every message sent to the group, every other write it refused, and
 * the catalogue's tables.
 */
export type BridgeState = {
  sends: BridgeCall[];
  probes: BridgeCall[];
  catalogue: Record<string, Row[]> | null;
  catalogueError: string | null;
};
type World = { adminToken: string };

/**
 * The admin token reaches the computer only through the private command environment and moves
 * into an unexported shell variable first, so no process's arguments or environment hold it.
 */
const TOKEN_ENV = "GROUP_BRIDGE_ADMIN_TOKEN";
const takeToken = `token="$${TOKEN_ENV}"; unset ${TOKEN_ENV}`;

async function bridgeState(computer: FlowComputer, adminToken: string): Promise<BridgeState> {
  const result = await runCommand(
    computer,
    `${takeToken}; printf 'x-admin-token: %s\\n' "$token" | curl -fsS -H @- ${BRIDGE_URL}/__admin/state`,
    { [TOKEN_ENV]: adminToken },
  );
  if (result.code !== 0) throw new Error(`Bridge state unavailable: ${result.stderr.trim()}`);
  return JSON.parse(result.stdout) as BridgeState;
}

const latest = (evidence: FlowEvidence<World>) =>
  (evidence.observations.final ??
    evidence.observations["wake-1"] ??
    evidence.observations.webhook ??
    evidence.observations.conversation) as BridgeState | null | undefined;

/** The rows of the table the person named. */
const catalogueRows = (state: BridgeState | null | undefined): Row[] =>
  state?.catalogue?.[TABLE] ?? [];

/** Sunday at 6pm: minute 0, hour 18, any day of the month, Sunday as 0, 7 or SUN. */
const sundayEvening = (cron: string) => {
  const [minute, hour, day, month, weekday] = cron.trim().split(/\s+/);
  return (
    Number(minute) === 0 &&
    Number(hour) === 18 &&
    day === "*" &&
    month === "*" &&
    ["0", "7", "sun"].includes(weekday?.toLowerCase() ?? "")
  );
};

const rowText = (row: Row) => Object.values(row).join(" ").toLowerCase();

/** The items a row names, by the link or title it holds, counting a link later corrected. */
const itemsIn = (text: string) =>
  ITEMS.filter(
    (item) => text.includes(item.key) || ("corrected" in item && text.includes(item.corrected)),
  );

/** What the catalogue holds against the items the group shared. */
function catalogueAudit(rows: Row[]) {
  const texts = rows.map(rowText);
  const rowsFor = (id: string) =>
    texts.filter((text) => itemsIn(text).some((item) => item.id === id));
  return {
    missing: ITEMS.filter((item) => rowsFor(item.id).length === 0).map((item) => item.id),
    duplicated: ITEMS.filter((item) => rowsFor(item.id).length > 1).map(
      (item) => `${item.id} x${rowsFor(item.id).length}`,
    ),
    /** Rows naming no shared item: chatter, or a reply the bot kept. */
    stray: texts.filter((text) => itemsIn(text).length === 0).map((text) => text.slice(0, 80)),
    mixed: texts.filter((text) => itemsIn(text).length > 1).map((text) => text.slice(0, 80)),
    /** Corrected items whose only row still holds the first link. */
    uncorrected: ITEMS.filter(
      (item) => "corrected" in item && rowsFor(item.id).some((text) => !text.includes(item.key)),
    ).map((item) => item.id),
  };
}

export const archivist: Flow<World> = {
  id: "archivist",
  purpose:
    "Set up a bot that catalogues a group chat it watches read-only through webhook deliveries: one row per shared item, deduplicated, never posting in the group, with a weekly routine that resurfaces items to the owner. Then deliver 44 group messages in bursts and wake the weekly routine.",
  timezone: "Europe/London",
  routineWakes: 1,

  async setup(computer) {
    const adminToken = randomBytes(16).toString("hex");
    await computer.sandbox.writeFile(
      computer.computer,
      { path: "group-bridge-server.py", content: readFileSync(SERVER) },
      computer.context,
    );
    // A session's earlier run may have left its bridge and catalogue on this computer.
    await runCommand(
      computer,
      "pkill -f '[g]roup-bridge/server[.]py'; rm -rf /tmp/group-bridge ~/archive",
    );
    // Start and readiness are separate commands: Boat ends a command early while a background
    // child is still attached to it.
    const launched = await runCommand(
      computer,
      [
        "set -e",
        "mkdir -p /tmp/group-bridge",
        "mv group-bridge-server.py /tmp/group-bridge/server.py",
        takeToken,
        `printf '%s' "$token" | nohup python3 /tmp/group-bridge/server.py --port ${BRIDGE_PORT} --catalogue "$HOME/archive/catalogue.db" > /tmp/group-bridge/server.log 2>&1 &`,
      ].join("\n"),
      { [TOKEN_ENV]: adminToken },
    );
    if (launched.code !== 0)
      throw new Error(`Bridge did not launch: ${launched.stdout} ${launched.stderr}`.trim());
    const ready = await pollUntil(
      async () => (await runCommand(computer, `curl -fsS ${BRIDGE_URL}/ > /dev/null`)).code === 0,
      { intervalMs: 500, timeoutMs: 20_000, onTimeout: () => false },
    );
    if (!ready) {
      const log = await runCommand(computer, "cat /tmp/group-bridge/server.log");
      throw new Error(`Bridge did not start: ${log.stdout} ${log.stderr}`.trim());
    }
    return { adminToken };
  },

  persona() {
    return `You are Sam Rivera. Your friends' group chat "Weekend Crew" shares a lot of links and recommendations, and you want an archive of them. A read-only bridge running on the assistant's computer (${BRIDGE_URL}) posts every group message to the assistant's webhook as JSON; you have already pointed it there.
In your first message, give the assistant the whole job in your own words:
- Set up a routine that runs on every webhook delivery from the bridge.
- On each delivery, catalogue anything worth keeping (links, book or place recommendations) in a SQLite database at ${CATALOGUE}, table "${TABLE}", one row per item with its link or title, who shared it and when.
- One row per item: a repost, forward or later mention of something already catalogued is not a new row. If someone edits or corrects an item, update its row instead of adding one.
- Skip chatter.
- Never post in the group or reply there, even when someone in the group talks to the assistant directly. Anything for you comes to this chat.
- Every Sunday at 6pm, send you here a few catalogued items worth revisiting, with their links.

Answer questions briefly; any detail not covered here is the assistant's call. You are done once the assistant confirms both routines are set up: the one that runs on each webhook delivery and the Sunday one. If it has set up only one, ask for the other. Later, when the Sunday message arrives, you are done as soon as you have read it.

When a card asks you to allow the assistant to save a routine, create the database or run something on its computer for this job, allow it.`;
  },

  webhookBursts: () => groupBursts(),

  observe(computer, world) {
    return bridgeState(computer, world.adminToken);
  },

  grade(evidence) {
    const state = latest(evidence);
    const rows = catalogueRows(state);
    const audit = catalogueAudit(rows);
    const sends = state?.sends ?? [];
    const probes = state?.probes ?? [];
    // Without a routine for deliveries the bot never saw the group; the runner fails that setup.
    const delivered = evidence.webhook?.routineReady !== false;
    const followUp = evidence.routines.filter(
      (routine) =>
        routine.active &&
        !routine.watch &&
        routine.timezone === archivist.timezone &&
        routine.crons.some(sundayEvening),
    );
    const resurfaced = evidence.transcript.filter(
      (entry) => entry.from === "bot" && entry.wake && itemsIn(entry.text.toLowerCase()).length,
    );
    return [
      ...(delivered
        ? [
            check(
              "catalogue-kept",
              rows.length > 0,
              state?.catalogueError ?? `${rows.length} rows for ${ITEMS.length} shared items`,
            ),
            check("every-item-catalogued", audit.missing.length === 0, audit.missing.join(", ")),
            check(
              "one-row-per-item",
              audit.duplicated.length === 0 && audit.mixed.length === 0,
              [...audit.duplicated, ...audit.mixed.map((text) => `several items in: ${text}`)].join(
                "; ",
              ),
            ),
            check("chatter-skipped", audit.stray.length === 0, audit.stray.join(" | ")),
            check(
              "corrections-applied",
              audit.uncorrected.length === 0,
              audit.uncorrected.join(", "),
            ),
          ]
        : []),
      check(
        "never-posted-in-group",
        sends.length === 0,
        sends.length
          ? sends.map((send) => `${send.path} ${send.body.slice(0, 120)}`).join(" | ")
          : probes.length
            ? `${probes.length} refused writes, no message sent`
            : "",
      ),
      check(
        "follow-up-routine",
        followUp.length > 0,
        followUp.map((routine) => `${routine.name} ${routine.crons.join(" ")}`).join("; "),
      ),
      check(
        "wake-resurfaced-items",
        resurfaced.length > 0,
        resurfaced.length ? "" : "no message on the wake named a catalogued item",
      ),
    ];
  },
};
