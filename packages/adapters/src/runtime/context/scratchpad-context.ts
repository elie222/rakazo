import { byteLength, escapePromptData, truncateUtf8 } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import type { ScratchpadToolDeps } from "../../tasks/scratchpad-tools.js";
import {
  SCRATCHPAD_CLOSING,
  SCRATCHPAD_CUT_HINT,
  SCRATCHPAD_PREAMBLE,
  scratchpadCompletedNote,
  scratchpadMoreItemsNote,
  scratchpadParkedNote,
} from "./scratchpad-context.prompt.js";

const MAX_SCRATCHPAD_CONTEXT_BYTES = 4 * 1024;
const MAX_OPEN_ITEMS = 40;
const NOTES_SEPARATOR = " — ";
const CUT = "…";

type ScratchpadScope = { spaceId: string; botId: string; memberUserId?: string | null };

type PromptRow = {
  status: "open" | "parked" | "done";
  id: string;
  title: string;
  notes: string;
  total: number;
  userCompletedAt: Date | null;
};

async function completedForTurn(
  prisma: PrismaClient,
  scope: ScratchpadScope,
  at: Date,
  done: PromptRow[],
) {
  if (!done.length) return "";
  // Use the previous successful turn as the boundary so failed attempts don't consume check-offs.
  const previous = await prisma.run.findFirst({
    where: {
      spaceId: scope.spaceId,
      botId: scope.botId,
      thread: { memberUserId: scope.memberUserId ?? null },
      OR: [{ trigger: "user" }, { trigger: "follow_up", sourceMessage: { role: "user" } }],
      status: "completed",
      createdAt: { lt: at },
    },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const titles = done
    .filter(
      (item) => item.userCompletedAt && (!previous || item.userCompletedAt > previous.createdAt),
    )
    .map((item) => escapePromptData(item.title));
  return titles.length ? scratchpadCompletedNote(titles) : "";
}

export async function loadAgentScratchpadContext(
  deps: ScratchpadToolDeps | { prisma: PrismaClient },
  { userTurnAt, ...input }: ScratchpadScope & { userTurnAt?: Date },
  maxBytes = MAX_SCRATCHPAD_CONTEXT_BYTES,
): Promise<string | undefined> {
  // One tenant-scoped snapshot. Never transfer parked notes or unbounded completed history.
  const rows = await deps.prisma.$queryRaw<PromptRow[]>`
    WITH scoped AS NOT MATERIALIZED (
      SELECT * FROM scratchpad_items
      WHERE "spaceId" = ${input.spaceId} AND "botId" = ${input.botId}
        AND "memberUserId" IS NOT DISTINCT FROM ${input.memberUserId ?? null}::text
    )
    (SELECT status, id, title, notes, "userCompletedAt", count(*) OVER ()::int AS total, "updatedAt", "createdAt"
      FROM scoped WHERE status = 'open'
      ORDER BY "updatedAt" DESC, "createdAt" DESC, id LIMIT ${MAX_OPEN_ITEMS})
    UNION ALL
    (SELECT status, id, title, '', "userCompletedAt", 0, NULL, NULL
      FROM scoped WHERE status = 'done' AND "userCompletedAt" <= ${userTurnAt ?? null}::timestamp
      ORDER BY "userCompletedAt" DESC, id LIMIT 5)
    UNION ALL
    SELECT 'parked', '', '', '', NULL, count(*)::int, NULL, NULL FROM scoped WHERE status = 'parked'
    ORDER BY "updatedAt" DESC, "createdAt" DESC, "userCompletedAt" DESC, id
  `;
  const items = rows.filter((row) => row.status === "open");
  const parked = rows.find((row) => row.status === "parked")?.total ?? 0;
  const completed = userTurnAt
    ? await completedForTurn(
        deps.prisma,
        input,
        userTurnAt,
        rows.filter((row) => row.status === "done"),
      )
    : "";
  const notice = truncateUtf8(completed, Math.floor(maxBytes / 3));
  if (items.length === 0 && parked === 0) return notice || undefined;
  return notice + formatOpenItems(items, parked, maxBytes - byteLength(notice));
}

function formatOpenItems(items: PromptRow[], parked: number, maxBytes: number) {
  const fixedBytes = byteLength(SCRATCHPAD_PREAMBLE) + byteLength(SCRATCHPAD_CLOSING);
  if (maxBytes <= fixedBytes)
    return truncateUtf8(`${SCRATCHPAD_PREAMBLE}${SCRATCHPAD_CLOSING}`, maxBytes);

  const entries = items.slice(0, MAX_OPEN_ITEMS).map((item, index) => ({
    head: `${index === 0 ? "" : "\n"}- [${item.status}] ${escapePromptData(item.title)}`,
    notes: escapePromptData(item.notes.trim()),
    tail: ` (id: ${escapePromptData(item.id)})`,
  }));
  const total = items[0]?.total ?? 0;
  const more =
    (total > MAX_OPEN_ITEMS ? scratchpadMoreItemsNote(total - MAX_OPEN_ITEMS) : "") +
    (parked > 0 ? scratchpadParkedNote(parked) : "");
  const bodyBytes = maxBytes - fixedBytes;
  const titles = entries.map((entry) => entry.head + entry.tail).join("");
  const withoutNotes = titles + more;
  // Titles alone overflow: keep what fits, newest first, and always the counts and hints after them.
  if (byteLength(withoutNotes) >= bodyBytes) {
    return `${SCRATCHPAD_PREAMBLE}${keepEnding(titles, more, bodyBytes)}${SCRATCHPAD_CLOSING}`;
  }

  // Every item keeps its title, so one long note cannot hide the other open work.
  const wanted = entries.map((entry) =>
    entry.notes ? byteLength(NOTES_SEPARATOR) + byteLength(entry.notes) : 0,
  );
  const notesBytes = bodyBytes - byteLength(withoutNotes);
  const fits = wanted.reduce((sum, bytes) => sum + bytes, 0) <= notesBytes;
  const hint = fits ? "" : truncateUtf8(SCRATCHPAD_CUT_HINT, bodyBytes);
  if (byteLength(hint) > notesBytes) {
    return `${SCRATCHPAD_PREAMBLE}${keepEnding(titles, more + hint, bodyBytes)}${SCRATCHPAD_CLOSING}`;
  }
  const granted = fits ? wanted : shareBytes(wanted, notesBytes - byteLength(hint));
  const lines = entries.map((entry, index) => {
    if (granted[index] === wanted[index]) {
      return `${entry.head}${entry.notes ? NOTES_SEPARATOR + entry.notes : ""}${entry.tail}`;
    }
    const kept = truncateUtf8(
      entry.notes,
      granted[index]! - byteLength(NOTES_SEPARATOR) - byteLength(CUT),
    );
    const cutNote =
      granted[index]! >= byteLength(NOTES_SEPARATOR + CUT) ? NOTES_SEPARATOR + kept + CUT : "";
    return `${entry.head}${cutNote}${entry.tail}`;
  });
  return `${SCRATCHPAD_PREAMBLE}${lines.join("")}${more}${hint}${SCRATCHPAD_CLOSING}`;
}

/** Cuts `text` so `ending` still fits after it within `maxBytes`. */
function keepEnding(text: string, ending: string, maxBytes: number): string {
  const kept = truncateUtf8(ending, maxBytes);
  return truncateUtf8(text, maxBytes - byteLength(kept)) + kept;
}

/** Splits `total` so short requests are met in full and the longest share what is left. */
function shareBytes(wanted: readonly number[], total: number): number[] {
  const granted = wanted.map(() => 0);
  let left = total;
  const smallestFirst = wanted.map((_, index) => index).sort((a, b) => wanted[a]! - wanted[b]!);
  smallestFirst.forEach((index, position) => {
    granted[index] = Math.min(wanted[index]!, Math.floor(left / (smallestFirst.length - position)));
    left -= granted[index]!;
  });
  return granted;
}
