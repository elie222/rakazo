import { describe, expect, it } from "vitest";
import type { RunContext } from "../assembly/run-context.js";
import { listAccessLines, pageListProblem } from "./run-tools-page-lists.js";

const rows = [
  { id: "deals", name: "Deals", memberUserId: null },
  { id: "mine", name: "My notes", memberUserId: "user-1" },
].map((row) => ({
  ...row,
  spaceId: "space-1",
  archivedAt: null,
  fields: [
    { id: "title", name: "Name", type: "text", primary: true },
    { id: "value", name: "Value", type: "number" },
  ],
}));

const context = (privateMemberUserId: string | null = null) =>
  ({
    deps: {
      prisma: {
        collection: {
          findFirst: async ({ where }: { where: { id: string } }) =>
            rows.find(({ id }) => id === where.id) ?? null,
        },
      },
    },
    bot: { id: "bot-1" },
    run: { spaceId: "space-1", userId: "user-1" },
    privateMemberUserId,
  }) as unknown as RunContext;

const page = (sources: object) =>
  `/* page-sources ${JSON.stringify(sources)} */\nexport default () => null;`;

describe("a page's lists", () => {
  it("says what is wrong with a list the page cannot use", async () => {
    const problem = (binding: object, member?: string) =>
      pageListProblem(context(member), page({ deals: binding }));
    expect(await problem({ collection: "deals", fields: ["title"] })).toBeUndefined();
    expect(await problem({ collection: "gone" })).toContain("no list with id gone");
    expect(await problem({ collection: "deals", fields: ["amount"] })).toContain(
      "no field amount. Its fields: title, value",
    );
    expect(await problem({ collection: "deals", allow: ["create"] }, "user-1")).toContain(
      "leave allow out",
    );
  });

  it("shows the owner of a shared page what readers would gain or lose", async () => {
    const before = page({ deals: { collection: "deals", fields: ["title"] } });
    const after = page({
      deals: { collection: "deals", allow: ["delete"] },
      notes: { collection: "mine" },
    });
    expect(await listAccessLines(context(), before, after)).toEqual([
      "- List Deals: title",
      "+ List Deals: all fields; readers who can edit may delete",
      "+ List My notes: all fields",
    ]);
    expect(await listAccessLines(context(), before, before)).toEqual([]);
  });
});
