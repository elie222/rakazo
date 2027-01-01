import { describe, expect, it } from "vitest";
import { querySearchTokens, searchTokens } from "../encryption/content-crypto.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { listCollectionRecords } from "./collections.js";

const key = { id: "key-1", spaceId: "space-1", version: 1, key: new Uint8Array(32) };

const fields = [
  { id: "title", name: "Title", type: "text", primary: true },
  {
    id: "status",
    name: "Status",
    type: "select",
    options: [
      { id: "doing", label: "In progress" },
      { id: "finished", label: "Done" },
      { id: "in", label: "In review" },
      { id: "x", label: "Blocked" },
    ],
  },
  { id: "tags", name: "Tags", type: "multi_select", options: [{ id: "p1", label: "Urgent" }] },
];

type Row = ReturnType<typeof row>;
type TokenFilter = { OR?: Array<{ searchTokens?: { hasEvery: number[] } }> };
type Page = { where: TokenFilter; cursor?: { id: string }; take: number };

function row(id: string, values: Record<string, string | string[]>) {
  const at = new Date("2026-01-01T00:00:00Z");
  return {
    id,
    collectionId: "list-1",
    spaceId: "space-1",
    values,
    startsAt: null,
    endsAt: null,
    allDay: false,
    createdByBotId: null,
    createdByUserId: null,
    archivedAt: null,
    createdAt: at,
    updatedAt: at,
    searchTokens: searchTokens(key, { words: "", strings: Object.values(values).flat() }),
  };
}

/** The ids found in `rows`, which all have the same age, so the higher id comes first. */
async function find(rows: Row[], query: string, encrypted: boolean) {
  const ordered = [...rows].sort((a, b) => (a.id < b.id ? 1 : -1));
  const client = {
    collection: { findFirst: async () => ({ id: "list-1", archivedAt: null, fields }) },
    collectionRecord: {
      findMany: async ({ where, cursor, take }: Page) => {
        const found = ordered.filter(
          (candidate) =>
            !where.OR ||
            where.OR.some((branch) =>
              branch.searchTokens?.hasEvery.every((token) =>
                candidate.searchTokens.includes(token),
              ),
            ),
        );
        const start = found.findIndex((candidate) => candidate.id === cursor?.id) + 1;
        return found.slice(start, start + take);
      },
    },
    ...(encrypted && {
      $contentEncryption: () => ({
        messageSearchTokens: async (_spaceId: string, text: string) => [
          querySearchTokens(key, text, "prefix"),
        ],
      }),
    }),
  } as unknown as PrismaClient;
  const actor = { spaceId: "space-1", userId: "user-1" };
  const records = await listCollectionRecords(client, actor, { collectionId: "list-1", query });
  return records.map((record) => record.id);
}

describe("searching a list", () => {
  it.each([false, true])("finds records by the choice shown (encrypted: %s)", async (encrypted) => {
    const rows = [
      row("started", { title: "Draft", status: "doing" }),
      row("billed", { title: "Invoice", status: "finished" }),
      row("rush", { title: "Call", tags: ["p1"] }),
      row("report", { title: "Progress report" }),
      row("stuck", { title: "Move", status: "x" }),
    ];
    expect(await find(rows, "progress", encrypted)).toEqual(["started", "report"]);
    expect(await find(rows, "urgent", encrypted)).toEqual(["rush"]);
    // An id too short to have tokens.
    expect(await find(rows, "blocked", encrypted)).toEqual(["stuck"]);
    // A query too short to have them, which a matching choice must not narrow.
    expect(await find(rows, "d", encrypted)).toEqual(["stuck", "started", "billed"]);
  });

  it("still finds an old text match when a choice's short id fits thousands of records", async () => {
    const invoice = row("invoice", { title: "Invoice" });
    const rows = [
      ...Array.from({ length: 2_000 }, (_, index) => ({ ...invoice, id: `invoice-${index}` })),
      row("agenda", { title: "Review notes" }),
    ];
    expect(await find(rows, "review", true)).toEqual(["agenda"]);
  });
});
