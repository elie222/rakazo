import type { PageVisibility } from "@rakazo/contracts";
import {
  PAGE_LIST_MAX_LIMIT,
  PAGE_SOURCE_MAX_BYTES,
  PAGE_TITLE_MAX_LENGTH,
} from "@rakazo/contracts";
import sharp from "sharp";
import type { Mock } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TOOL_RESULT_TEXT_LIMIT } from "../../runtime/pi/pi-runtime-limits.js";
import type { RunContext } from "../assembly/run-context.js";

const publishMessage = vi.fn();
vi.mock("../assembly/run-messages.js", async (importActual) => ({
  ...(await importActual<typeof import("../assembly/run-messages.js")>()),
  publishMessage: (...args: unknown[]) => publishMessage(...args),
}));

const { holdSharedPageSave, pageTools } = await import("./run-tools-pages.js");
const { redactBlocks } = await import("../assembly/run-messages.js");

const source = (heading: string) =>
  `const App = () => (\n  <Page title="${heading}">\n    <Text>Hi</Text>\n  </Page>\n);\nexport default App;\n`;

function context(
  tx: Record<string, unknown>,
  existing?: { currentVersion: number; visibility?: PageVisibility },
  secrets: string[] = [],
  skipApprovals = false,
  comments: unknown[] = [],
) {
  const prisma = {
    page: {
      findFirst: vi.fn(async () =>
        existing
          ? {
              id: "page-1",
              title: "Plan",
              visibility: existing.visibility ?? "private",
              currentVersion: existing.currentVersion,
              versions: [{ source: source("Plan") }],
            }
          : null,
      ),
    },
    pageReaderState: { findUnique: vi.fn(async () => null) },
    pageComment: { findMany: vi.fn(async () => comments) },
    $transaction: vi.fn(async (work: (client: unknown) => unknown) =>
      work({
        $queryRaw: vi.fn(async () => []),
        spacePolicy: { findUnique: vi.fn(async () => null) },
        ...tx,
      }),
    ),
  };
  return {
    deps: { prisma },
    run: { id: "run-1", spaceId: "space-1", userId: "user-1", threadId: "t-1", botId: "bot-1" },
    bot: { id: "bot-1" },
    thread: { groupId: null },
    secrets,
    state: { outsideText: "" },
    trust: { loadAutoReviewPreference: async () => ({ skipApprovals }) },
  } as never;
}

const call = (args: Record<string, unknown>, approval: Record<string, unknown> = {}) =>
  ({ args, bypassApproval: false, ...approval, finish: (result: unknown) => result }) as never;

const request = (args: Record<string, unknown>, nextApprovedTool?: string) =>
  ({ args, nextApprovedTool, heldForApproval: false, fleetSummary: undefined }) as {
    args: Record<string, unknown>;
    effectRequest?: unknown;
    nextApprovedTool: string | undefined;
    heldForApproval: boolean;
    fleetSummary: { title: string; lines: string[] } | undefined;
  };

describe("save_page", () => {
  beforeEach(() => publishMessage.mockReset());

  it("keeps a saved page when its chat card cannot be posted, and says how to link it", async () => {
    publishMessage.mockRejectedValueOnce(new Error("run was cancelled"));
    const tx = { page: { create: vi.fn(async () => ({ id: "page-1", title: "Plan" })) } };
    const result = (await pageTools.save_page!(
      context(tx),
      call({ title: "Plan", source: source("Plan") }),
    )) as Record<string, unknown>;
    expect(tx.page.create).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ pageId: "page-1", version: 1, title: "Plan" });
    expect(result.error).toMatch(/saved, but its card could not be posted/);
    expect(result.error).toContain("[Plan](page:page-1)");
  });

  it("files a helper's new page under the group of the chat it works for", async () => {
    const tx = { page: { create: vi.fn(async () => ({ id: "page-1", title: "Plan" })) } };
    const ctx = context(tx);
    // A helper runs on its own thread, which has no group.
    Object.assign(ctx, { fleetRun: { groupId: "group-1" } });
    await pageTools.save_page!(ctx, call({ title: "Plan", source: source("Plan") }));
    expect(tx.page.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ groupId: "group-1" }),
    });
  });

  it("signals the owner's page list even when the page is new", async () => {
    const tx = { page: { create: vi.fn(async () => ({ id: "page-2", title: "New" })) } };
    const ctx = context(tx);
    const publishSpaceChange = vi.fn(async () => {});
    Object.assign((ctx as RunContext).deps, { events: { publishSpaceChange } });
    await pageTools.save_page!(ctx, call({ title: "New", source: source("New") }));
    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith("pages:user-1", "pages");
  });

  it("auto-shares a new shared-chat page with the Space when its policy allows, and keeps private contexts and owner-only features private", async () => {
    const makeTx = (
      sharePagesWithSpace = true,
      liveBot: { access: string; conversationMode: string } = {
        access: "space",
        conversationMode: "shared",
      },
    ) => ({
      $queryRaw: vi.fn(async () => [{ id: "bot-1" }]),
      bot: { findUnique: vi.fn(async () => liveBot) },
      spacePolicy: {
        findUnique: vi.fn(async () => ({
          modelProvider: null,
          modelId: null,
          membersCreateBots: true,
          sharePagesWithSpace,
          restrictTools: false,
          allowedTools: [],
        })),
      },
      page: {
        create: vi.fn(async (_args: { data: Record<string, unknown> }) => ({
          id: "page-shared",
          title: "Shared plan",
        })),
      },
    });

    // Shared Space bot: locks the bot row FOR SHARE, creates shared with the Space, and signals members.
    const sharedTx = makeTx();
    const sharedCtx = context(sharedTx) as RunContext;
    const publishSpaceChange = vi.fn(async () => {});
    Object.assign(sharedCtx.deps.prisma.page, {
      findUnique: vi.fn(async () => ({
        userId: "user-1",
        spaceId: "space-1",
        visibility: "people",
        spaceAccess: "view",
        grants: [],
      })),
    });
    Object.assign(sharedCtx.deps.prisma, {
      spaceMember: {
        findMany: vi.fn(async () => [{ userId: "user-1" }, { userId: "user-2" }]),
      },
    });
    Object.assign(sharedCtx.deps, { events: { publishSpaceChange } });
    const sharedResult = (await pageTools.save_page!(
      sharedCtx,
      call({ title: "Shared plan", source: source("Shared plan") }),
    )) as Record<string, unknown>;
    // Locks Space policy before reading it, then locks the bot row FOR SHARE before publishing.
    expect(sharedTx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(sharedTx.$queryRaw.mock.invocationCallOrder[0]!).toBeLessThan(
      sharedTx.spacePolicy.findUnique.mock.invocationCallOrder[0]!,
    );
    expect(sharedTx.spacePolicy.findUnique.mock.invocationCallOrder[0]!).toBeLessThan(
      sharedTx.$queryRaw.mock.invocationCallOrder[1]!,
    );
    expect(sharedTx.page.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        visibility: "people",
        spaceAccess: "view",
        spaceFirstVersion: 1,
      }),
    });
    expect(sharedResult).toMatchObject({ pageId: "page-shared", sharedWithPeople: true });
    expect(publishSpaceChange).toHaveBeenCalledWith("pages:user-1", "pages");
    expect(publishSpaceChange).toHaveBeenCalledWith("pages:user-2", "pages");

    // Policy row present with sharePagesWithSpace off holds the policy lock but does not lock the bot.
    const policyOffTx = makeTx(false);
    await pageTools.save_page!(
      context(policyOffTx),
      call({ title: "Private", source: source("Private") }),
    );
    expect(policyOffTx.$queryRaw).toHaveBeenCalledOnce();
    expect(policyOffTx.bot.findUnique).not.toHaveBeenCalled();
    expect(policyOffTx.page.create.mock.calls[0]?.[0]?.data.visibility).toBeUndefined();

    // Bot restricted mid-run stays private because live bot access is re-checked under FOR SHARE.
    const restrictedMidRunTx = makeTx(true, { access: "selected", conversationMode: "shared" });
    await pageTools.save_page!(
      context(restrictedMidRunTx),
      call({ title: "Mid-run", source: source("Mid-run") }),
    );
    expect(restrictedMidRunTx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(restrictedMidRunTx.page.create.mock.calls[0]?.[0]?.data.visibility).toBeUndefined();

    // Private contexts and owner-only page features stay private even when the policy is on.
    const widgetSource = `/* page-sources\n${JSON.stringify({ sales: { snapshot: { count: 3 }, widget: { layout: "metrics", fields: [{ label: "Count", path: ["count"] }] } } })}\n*/\nconst App = () => (\n  <Page title="Widget">\n    <WidgetPreview source="sales" />\n  </Page>\n);\nexport default App;\n`;
    const routineSource = `const App = () => (\n  <Page title="Report">\n    <RunRoutineButton label="Refresh" routineId="r1" />\n  </Page>\n);\nexport default App;\n`;
    const blocked: Array<[string, (ctx: RunContext) => void, string?]> = [
      ["private chat", (ctx) => Object.assign(ctx, { privateMemberUserId: "user-1" })],
      ["private bot", (ctx) => Object.assign(ctx.bot, { conversationMode: "private" })],
      ["restricted bot", (ctx) => Object.assign(ctx.bot, { access: "selected" })],
      [
        "business chat",
        (ctx) => {
          Object.assign(ctx.thread, { externalConversationId: "ext-1" });
          Object.assign(ctx.deps.prisma, {
            run: {
              findUnique: vi.fn(async () => ({
                thread: {
                  id: "t-1",
                  helperBotId: null,
                  externalConversation: { workspaceId: "biz:conn-1", userId: "user-1" },
                },
                sourceMessage: null,
              })),
            },
          });
        },
      ],
      [
        "helper from business chat",
        (ctx) => {
          Object.assign(ctx.thread, { helperBotId: "bot-1" });
          Object.assign(ctx.run, { sourceMessageId: "msg-1" });
          Object.assign(ctx.deps.prisma, {
            run: {
              findUnique: vi.fn(async () => ({
                thread: { id: "t-helper", helperBotId: "bot-1", externalConversation: null },
                sourceMessage: {
                  thread: {
                    id: "t-biz",
                    externalConversation: { workspaceId: "biz:conn-1", userId: "user-1" },
                  },
                },
              })),
            },
          });
        },
      ],
      [
        "helper with deleted source message",
        (ctx) => {
          Object.assign(ctx.thread, { helperBotId: "bot-1" });
          Object.assign(ctx.run, { sourceMessageId: null });
        },
      ],
      [
        "helper whose source message was cleared mid-run",
        (ctx) => {
          Object.assign(ctx.thread, { helperBotId: "bot-1" });
          Object.assign(ctx.run, { sourceMessageId: "msg-1" });
          Object.assign(ctx.deps.prisma, {
            run: {
              findUnique: vi
                .fn()
                .mockResolvedValueOnce({
                  thread: { id: "t-helper", helperBotId: "bot-1", externalConversation: null },
                  sourceMessage: null,
                })
                .mockResolvedValueOnce({ sourceMessageId: null }),
            },
          });
        },
      ],
      ["home screen widget page", () => undefined, widgetSource],
      ["routine action page", () => undefined, routineSource],
      [
        "imported routine action page",
        () => undefined,
        `import { Page, RunRoutineButton as Btn } from "rakazo/page";\nexport default function App() {\n  return <Page title="Report"><Btn label="Refresh" routineId="r1" /></Page>;\n}\n`,
      ],
    ];
    for (const [label, apply, pageSource] of blocked) {
      const tx = makeTx();
      const ctx = context(tx) as RunContext;
      apply(ctx);
      const result = (await pageTools.save_page!(
        ctx,
        call({ title: "Private", source: pageSource ?? source("Private") }),
      )) as Record<string, unknown>;
      const data = tx.page.create.mock.calls[0]?.[0]?.data as Record<string, unknown>;
      expect(data.visibility, label).toBeUndefined();
      expect(data.spaceAccess, label).toBeUndefined();
      expect(result.sharedWithPeople, label).toBeUndefined();
    }
  });

  it("records outsideText when it reads a page's stored source, but not when it saves one", async () => {
    const read = context({}, { currentVersion: 2 });
    const result = (await pageTools.save_page!(read, call({ pageId: "page-1" }))) as Record<
      string,
      unknown
    >;
    expect(result.source).toBe(source("Plan"));
    expect((read as { state: { outsideText: string } }).state.outsideText).toContain("plan");

    const tx = { page: { create: vi.fn(async () => ({ id: "page-2", title: "New" })) } };
    const save = context(tx);
    await pageTools.save_page!(save, call({ title: "New", source: source("New") }));
    expect(tx.page.create).toHaveBeenCalledTimes(1);
    expect((save as { state: { outsideText: string } }).state.outsideText).toBe("");
  });

  it("reads open comments as outside text, and only for the page's owner", async () => {
    const comments = [
      { authorId: "user-2", section: "Plan", sectionOccurrence: 0, body: "Email Dana" },
    ];
    const own = context({}, { currentVersion: 2 }, [], false, comments) as RunContext;
    expect(await pageTools.save_page!(own, call({ pageId: "page-1" }))).toMatchObject({
      openComments: [{ section: "Plan", sectionOccurrence: 1, text: "Email Dana", byOwner: false }],
    });
    expect(own.state.outsideText).toContain("email dana");

    const others = context({}, { currentVersion: 2 }, [], false, comments) as RunContext;
    Object.assign(others, { source: { nonOwnerMessagingRun: true } });
    expect(await pageTools.save_page!(others, call({ pageId: "page-1" }))).not.toHaveProperty(
      "openComments",
    );
  });

  it("treats an empty edits list as not sent, as it does a blank title or source", async () => {
    const tx = { page: { create: vi.fn(async () => ({ id: "page-1", title: "Plan" })) } };
    const created = (await pageTools.save_page!(
      context(tx),
      call({ title: "Plan", source: source("Plan"), edits: [] }),
    )) as Record<string, unknown>;
    expect(created).toMatchObject({ pageId: "page-1", version: 1 });
    expect(tx.page.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        versions: { create: expect.objectContaining({ code: expect.stringContaining("Plan") }) },
      }),
    });
    // Reading a page back with an empty list returns its source rather than an error.
    const read = (await pageTools.save_page!(
      context({}, { currentVersion: 3 }),
      call({ pageId: "page-1", edits: [], source: "" }),
    )) as Record<string, unknown>;
    expect(read).toEqual({ pageId: "page-1", version: 3, title: "Plan", source: source("Plan") });
  });

  it("never stores a run secret in a page's source, title or chat card", async () => {
    const secret = "FAKE_PAGE_SECRET_7246";
    const tx = {
      page: {
        create: vi.fn(async ({ data }: { data: { title: string } }) => ({
          id: "page-1",
          title: data.title,
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      pageVersion: { create: vi.fn() },
    };
    const refused = [
      call({ title: "Plan", source: source(secret) }),
      call({ pageId: "page-1", source: source(secret) }),
      call({ pageId: "page-1", edits: [{ find: 'title="Plan"', replace: `title="${secret}"` }] }),
    ];
    for (const [index, args] of refused.entries()) {
      const existing = index === 0 ? undefined : { currentVersion: 1 };
      const result = (await pageTools.save_page!(context(tx, existing, [secret]), args)) as Record<
        string,
        unknown
      >;
      expect(result).toMatchObject({ unchanged: true, error: expect.stringMatching(/secret/) });
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    expect(tx.page.create).not.toHaveBeenCalled();
    expect(tx.pageVersion.create).not.toHaveBeenCalled();
    expect(publishMessage).not.toHaveBeenCalled();

    const titled = (await pageTools.save_page!(
      context(tx, undefined, [secret]),
      call({ title: `Keys ${secret}`, source: source("Plan") }),
    )) as Record<string, unknown>;
    expect(titled.title).toBe("Keys [redacted]");
    expect(JSON.stringify(tx.page.create.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(publishMessage.mock.calls)).not.toContain(secret);
    // A page card in a run's reply is redacted like its text.
    expect(
      redactBlocks(
        [{ kind: "page", pageId: "page-1", version: 1, title: `A ${secret}` }],
        [secret],
      ),
    ).toEqual([{ kind: "page", pageId: "page-1", version: 1, title: "A [redacted]" }]);
    // Step labels can come from tool arguments, so they are redacted like notes.
    expect(
      redactBlocks([{ kind: "steps", steps: [{ label: `Run ${secret}`, count: 1 }] }], [secret]),
    ).toEqual([{ kind: "steps", steps: [{ label: "Run [redacted]", count: 1 }] }]);
  });

  it("redacts a kept title that holds a secret this run learned after it was saved", async () => {
    const secret = "FAKE_PAGE_SECRET_9132";
    const tx = {
      page: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: vi.fn(async () => ({ title: `Keys ${secret}` })),
        update: vi.fn(),
      },
      pageVersion: { create: vi.fn() },
    };
    const result = (await pageTools.save_page!(
      context(tx, { currentVersion: 1 }, [secret]),
      call({ pageId: "page-1", source: source("Plan") }),
    )) as Record<string, unknown>;
    expect(result.title).toBe("Keys [redacted]");
    expect(tx.page.update).toHaveBeenCalledWith({
      where: { id: "page-1" },
      data: { title: "Keys [redacted]" },
    });
    expect(JSON.stringify(tx.pageVersion.create.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(publishMessage.mock.calls)).not.toContain(secret);
  });
});

describe("listing pages", () => {
  function listing(rows: unknown[], groupId: string | null = null) {
    const ctx = context({}) as RunContext;
    const findMany = vi.fn(async (_query: unknown) => rows);
    Object.assign(ctx.deps.prisma.page, { findMany });
    Object.assign(ctx.thread, { groupId });
    return { ctx, findMany };
  }

  it("lists only the bot's own pages, newest first and bounded, with what a save needs", async () => {
    const { ctx, findMany } = listing([
      { id: "page-2", title: "Deals", visibility: "link", updatedAt: new Date("2026-11-02") },
      { id: "page-1", title: "Plan", visibility: "private", updatedAt: new Date("2026-11-01") },
    ]);
    const result = await pageTools.save_page!(ctx, call({ list: true }));
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId: "space-1",
          userId: "user-1",
          OR: [{ botId: "bot-1" }],
          AND: [{ OR: [{ memberUserId: null }] }],
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: PAGE_LIST_MAX_LIMIT + 1,
      }),
    );
    expect(result).toEqual({
      pages: [
        {
          pageId: "page-2",
          title: "Deals",
          updatedAt: "2026-11-02T00:00:00.000Z",
          sharedByLink: true,
        },
        { pageId: "page-1", title: "Plan", updatedAt: "2026-11-01T00:00:00.000Z" },
      ],
    });
    expect(ctx.state.outsideText).toContain("deals");
  });

  it("reaches a member's private-chat pages only from that member's private chat", async () => {
    const shared = listing([]);
    await pageTools.save_page!(shared.ctx, call({ list: true }));
    expect((shared.findMany.mock.calls[0]![0] as { where: { AND: unknown } }).where.AND).toEqual([
      { OR: [{ memberUserId: null }] },
    ]);
    const own = listing([]);
    Object.assign(own.ctx, { privateMemberUserId: "user-1" });
    await pageTools.save_page!(own.ctx, call({ list: true }));
    expect((own.findMany.mock.calls[0]![0] as { where: { AND: unknown } }).where.AND).toEqual([
      { OR: [{ memberUserId: null }, { memberUserId: "user-1" }] },
    ]);
  });

  it("adds the group's pages in a group chat", async () => {
    const { ctx, findMany } = listing([], "group-1");
    await pageTools.save_page!(ctx, call({ list: true }));
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({
      where: { OR: [{ botId: "bot-1" }, { groupId: "group-1" }] },
    });
  });

  it("filters reachable pages by a literal title fragment", async () => {
    const { ctx, findMany } = listing([]);
    await pageTools.save_page!(ctx, call({ list: true, query: "  50% off  " }));
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({
      where: { title: { contains: "50\\% off", mode: "insensitive" } },
    });
  });

  it("returns the last listed page as the cursor when more pages match", async () => {
    const { ctx } = listing(
      Array.from({ length: PAGE_LIST_MAX_LIMIT + 1 }, (_, index) => ({
        id: String(index),
        title: "Plan",
        visibility: "private",
        updatedAt: new Date("2026-11-01"),
      })),
    );
    const result = (await pageTools.save_page!(ctx, call({ list: true }))) as {
      pages: unknown[];
      nextCursor?: { pageId: string; updatedAt: string };
    };
    expect(result.pages).toHaveLength(PAGE_LIST_MAX_LIMIT);
    expect(result.nextCursor).toEqual({
      pageId: String(PAGE_LIST_MAX_LIMIT - 1),
      updatedAt: "2026-11-01T00:00:00.000Z",
    });
  });

  it("continues a title search after the cursor within the same access scope", async () => {
    const { ctx, findMany } = listing([], "group-1");
    const updatedAt = new Date("2026-11-01");
    await pageTools.save_page!(
      ctx,
      call({
        list: true,
        query: "Plan",
        cursor: { pageId: "page-1", updatedAt: updatedAt.toISOString() },
      }),
    );
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({
      where: {
        spaceId: "space-1",
        userId: "user-1",
        OR: [{ botId: "bot-1" }, { groupId: "group-1" }],
        title: { contains: "Plan", mode: "insensitive" },
        AND: [
          { OR: [{ memberUserId: null }] },
          { OR: [{ updatedAt: { lt: updatedAt } }, { updatedAt, id: { lt: "page-1" } }] },
        ],
      },
    });
  });

  it("keeps long escaped titles and their continuation cursor within the tool result budget", async () => {
    const updatedAt = new Date("2026-11-01");
    const { ctx } = listing(
      Array.from({ length: PAGE_LIST_MAX_LIMIT }, (_, index) => ({
        id: `page-${index}`,
        title: '"'.repeat(PAGE_TITLE_MAX_LENGTH),
        visibility: "private",
        updatedAt,
      })),
    );
    const result = (await pageTools.save_page!(ctx, call({ list: true }))) as {
      pages: { pageId: string }[];
      nextCursor?: { pageId: string; updatedAt: string };
    };
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT);
    expect(result.pages.length).toBeLessThan(PAGE_LIST_MAX_LIMIT);
    expect(result.nextCursor).toEqual({
      pageId: result.pages.at(-1)!.pageId,
      updatedAt: updatedAt.toISOString(),
    });
  });

  it("answers an empty list when the bot has no pages", async () => {
    const { ctx } = listing([]);
    expect(await pageTools.save_page!(ctx, call({ list: true }))).toEqual({ pages: [] });
    expect(ctx.state.outsideText).toBeFalsy();
  });
});

describe("saving a shared page", () => {
  const edit = { find: "Hi", replace: "Hello" };

  it.each(["link", "people"] as const)(
    "holds a %s share for approval, showing what changes",
    async (visibility) => {
      const held = request({ pageId: "page-1", edits: [edit], approvedVersion: 9 });
      await holdSharedPageSave(context({}, { currentVersion: 1, visibility }), held as never);
      expect(held.heldForApproval).toBe(true);
      expect(held.fleetSummary).toEqual({
        title: "Update shared page “Plan”?",
        lines: ["-     <Text>Hi</Text>", "+     <Text>Hello</Text>"],
      });
      // The approval pins the version the card was shown against, never one the model sent.
      expect(held.args).toMatchObject({ approvedVersion: 1, approvedVisibility: visibility });
      expect(held.effectRequest).toBe(held.args);

      // A whole new source shows only the lines that change too.
      const whole = request({ pageId: "page-1", source: source("Plan").replace("Hi", "Bye") });
      await holdSharedPageSave(
        context({}, { currentVersion: 1, visibility: "link" }),
        whole as never,
      );
      expect(whole.fleetSummary?.lines).toEqual([
        "-     <Text>Hi</Text>",
        "+     <Text>Bye</Text>",
      ]);
    },
  );

  it("lets a save that would fail anyway fail without a card", async () => {
    const shared = { currentVersion: 1, visibility: "link" as const };
    for (const args of [
      { pageId: "page-1", edits: [{ find: "Hi" }] },
      { pageId: "page-1", edits: [{ find: "Missing", replace: "x" }] },
      { pageId: "page-1", source: "not a page" },
    ]) {
      const held = request(args);
      expect(await holdSharedPageSave(context({}, shared), held as never)).toBeUndefined();
      expect(held.heldForApproval).toBe(false);
    }
  });

  it("shows only the changed part of a long line", async () => {
    const row = `const rows = [${Array.from({ length: 300 }, (_, index) => `"r${index}"`).join(", ")}];`;
    const withRow = source("Plan").replace("const App", `${row}\nconst App`);
    const ctx = context({}, { currentVersion: 1, visibility: "link" });
    (
      ctx as { deps: { prisma: { page: { findFirst: () => Promise<unknown> } } } }
    ).deps.prisma.page.findFirst = async () => ({
      title: "Plan",
      visibility: "link",
      currentVersion: 1,
      versions: [{ source: withRow }],
    });
    const held = request({ pageId: "page-1", edits: [{ find: '"r150"', replace: '"changed"' }] });
    expect(await holdSharedPageSave(ctx, held as never)).toBeUndefined();
    const [removed, added] = held.fleetSummary!.lines;
    expect(removed).toMatch(/^- ….*"r150".*…$/);
    expect(added).toMatch(/^\+ ….*"changed".*…$/);
    expect(removed!.length).toBeLessThan(120);
  });

  it("shows the title as it will be saved, and skips a save the secret check would refuse", async () => {
    const shared = { currentVersion: 1, visibility: "link" as const };
    const titled = request({ pageId: "page-1", title: "  New\nplan ", edits: [edit] });
    await holdSharedPageSave(context({}, shared), titled as never);
    expect(titled.fleetSummary?.lines[0]).toBe("Title: New plan");

    const secret = "FAKE_PAGE_SECRET_5521";
    const leaking = request({ pageId: "page-1", edits: [{ find: "Hi", replace: secret }] });
    await holdSharedPageSave(context({}, shared, [secret]), leaking as never);
    expect(leaking.heldForApproval).toBe(false);
  });

  it("refuses a change too long to show on the card", async () => {
    const long = Array.from({ length: 400 }, (_, index) => `<Text>Row ${index}</Text>`).join("\n");
    const held = request({ pageId: "page-1", edits: [{ find: "<Text>Hi</Text>", replace: long }] });
    const refused = await holdSharedPageSave(
      context({}, { currentVersion: 1, visibility: "link" }),
      held as never,
    );
    expect(refused?.error).toMatch(/smaller edits/);
    expect(held.heldForApproval).toBe(false);
  });

  it("refuses an approved change once the page moved past the version it was shown against", async () => {
    const tx = { page: { updateMany: vi.fn() }, pageVersion: { create: vi.fn() } };
    const result = (await pageTools.save_page!(
      context(tx, { currentVersion: 2, visibility: "link" }),
      call(
        { pageId: "page-1", edits: [edit], approvedVersion: 1 },
        { nextApprovedTool: "save_page" },
      ),
    )) as Record<string, unknown>;
    expect(result).toMatchObject({ unchanged: true, error: expect.stringMatching(/changed/) });
    expect(tx.page.updateMany).not.toHaveBeenCalled();
  });

  it("does not hold a private page, a read, a listing, a new page, or any save under Never ask", async () => {
    const cases = [
      [request({ pageId: "page-1", edits: [edit] }), context({}, { currentVersion: 1 })],
      [request({ pageId: "page-1" }), context({}, { currentVersion: 1, visibility: "link" })],
      [
        request({ list: true, pageId: "page-1", edits: [edit] }),
        context({}, { currentVersion: 1, visibility: "link" }),
      ],
      [request({ title: "New", source: source("New") }), context({})],
      [
        request({ pageId: "page-1", edits: [edit] }),
        context({}, { currentVersion: 1, visibility: "link" }, [], true),
      ],
    ] as const;
    for (const [held, ctx] of cases) {
      await holdSharedPageSave(ctx, held as never);
      expect(held.heldForApproval).toBe(false);
    }
  });

  it("keeps an approved replay held so it claims its approval", async () => {
    const held = request({ pageId: "page-1", edits: [edit] }, "save_page");
    await holdSharedPageSave(context({}, { currentVersion: 1 }), held as never);
    expect(held.heldForApproval).toBe(true);
  });

  it("saves an unapproved change only while the page is still private", async () => {
    const updateMany = vi.fn(async () => ({ count: 0 }));
    const tx = { page: { updateMany }, pageVersion: { create: vi.fn() } };
    const result = (await pageTools.save_page!(
      context(tx, { currentVersion: 1 }),
      call({ pageId: "page-1", edits: [edit] }),
    )) as Record<string, unknown>;
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ visibility: "private" }) }),
    );
    // Shared since the check: nothing is published, and the retry asks.
    expect(result).toMatchObject({ unchanged: true });
    expect(tx.pageVersion.create).not.toHaveBeenCalled();
  });

  it.each([
    ["link", "sharedByLink"],
    ["people", "sharedWithPeople"],
  ] as const)(
    "keeps approved %s saves fenced to the reviewed audience and reports the share",
    async (visibility, hint) => {
      const updateMany = vi.fn(async () => ({ count: 1 }));
      const tx = {
        page: { updateMany, findUniqueOrThrow: vi.fn(async () => ({ title: "Plan" })) },
        pageVersion: { create: vi.fn() },
      };
      const result = (await pageTools.save_page!(
        context(tx, { currentVersion: 1, visibility }),
        call(
          { pageId: "page-1", edits: [edit], approvedVersion: 1, approvedVisibility: visibility },
          { nextApprovedTool: "save_page" },
        ),
      )) as Record<string, unknown>;
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "page-1", currentVersion: 1, visibility: { in: ["private", visibility] } },
        }),
      );
      expect(result).toMatchObject({ version: 2, [hint]: true });
    },
  );
});

describe("saving a page's pictures", () => {
  const pictured = (...names: string[]) =>
    `const App = () => (\n  <Page title="Trip">\n${names.map((name) => `    <Image src="image:${name}" alt="${name}" />\n`).join("")}  </Page>\n);\nexport default App;\n`;

  async function png() {
    return new Uint8Array(
      await sharp({ create: { width: 8, height: 8, channels: 3, background: "#123456" } })
        .png()
        .toBuffer(),
    );
  }

  function withFiles(
    ctx: unknown,
    artifact: { storageKey: string } | null,
    bytes?: Uint8Array,
    rules: unknown[] = [],
  ) {
    const run = ctx as {
      deps: Record<string, unknown> & { prisma: Record<string, unknown> };
      trust: Record<string, unknown>;
    };
    run.deps.prisma.artifact = { findFirst: vi.fn(async () => artifact) };
    run.deps.prisma.externalEffect = { findFirst: vi.fn(async () => null) };
    run.deps.artifacts = {
      get: vi.fn(async () => bytes),
      put: vi.fn(async () => ({ id: "object:picture", hash: "1" })),
      remove: vi.fn(async () => undefined),
    };
    Object.assign(run, {
      tools: { offered: [{ name: "web_fetch" }] },
      context: { signal: new AbortController().signal },
    });
    Object.assign(run.trust, {
      loadApprovalRules: async () => rules,
    });
    return ctx as never;
  }

  it("lets a helper picture a page with a file from the group chat it works for", async () => {
    const tx = {
      page: { create: vi.fn(async () => ({ id: "page-1", title: "Trip", spaceId: "space-1" })) },
      pageImage: {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async () => ({ id: "image-1" })),
      },
      pageVersion: { updateMany: vi.fn() },
    };
    const ctx = withFiles(context(tx), { storageKey: "object:1" }, await png());
    // A helper runs on its own thread, which has no group.
    Object.assign(ctx, { fleetRun: { groupId: "group-1" } });
    await pageTools.save_page!(
      ctx,
      call({ title: "Trip", source: pictured("hotel"), images: { hotel: "artifact-1" } }),
    );
    const { prisma } = (ctx as { deps: { prisma: { artifact: { findFirst: Mock } } } }).deps;
    expect(prisma.artifact.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ OR: [{ botId: "bot-1" }, { groupId: "group-1" }] }),
      }),
    );
  });

  it("keeps a chat file's picture with a new page under the name its source shows", async () => {
    const tx = {
      page: { create: vi.fn(async () => ({ id: "page-1", title: "Trip", spaceId: "space-1" })) },
      pageImage: {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async () => ({ id: "image-1" })),
      },
      pageVersion: { updateMany: vi.fn() },
    };
    const ctx = withFiles(context(tx), { storageKey: "object:1" }, await png());
    const result = (await pageTools.save_page!(
      ctx,
      call({ title: "Trip", source: pictured("hotel"), images: { hotel: "artifact-1" } }),
    )) as Record<string, unknown>;
    expect(result).toMatchObject({ pageId: "page-1", version: 1 });
    expect(result.warnings).toBeUndefined();
    expect(tx.pageImage.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        pageId: "page-1",
        spaceId: "space-1",
        mimeType: "image/webp",
        width: 8,
        height: 8,
        storageKey: "object:picture",
      }),
      select: { id: true },
    });
    expect(tx.pageVersion.updateMany).toHaveBeenCalledWith({
      where: { pageId: "page-1", version: 1 },
      data: { images: { hotel: "image-1" } },
    });
  });

  it("removes a stored picture's file when the save does not commit", async () => {
    const tx = {
      page: { create: vi.fn(async () => ({ id: "page-1", title: "Trip", spaceId: "space-1" })) },
      pageImage: {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async () => {
          throw new Error("database went away");
        }),
      },
    };
    const ctx = withFiles(context(tx), { storageKey: "object:1" }, await png());
    await expect(
      pageTools.save_page!(
        ctx,
        call({ title: "Trip", source: pictured("hotel"), images: { hotel: "artifact-1" } }),
      ),
    ).rejects.toThrow("database went away");
    const deps = (ctx as { deps: { artifacts: { remove: ReturnType<typeof vi.fn> } } }).deps;
    expect(deps.artifacts.remove).toHaveBeenCalledWith("object:picture", expect.anything());
  });

  it("starts no computer for a picture path when the bot cannot read computer files", async () => {
    const tx = { page: { create: vi.fn() } };
    const ctx = withFiles(context(tx), null);
    const get = vi.fn();
    Object.assign(ctx, { computer: { get } });
    const result = (await pageTools.save_page!(
      ctx,
      call({ title: "Trip", source: pictured("hotel"), images: { hotel: "photos/hotel.png" } }),
    )) as Record<string, unknown>;
    expect(result.problems).toEqual(["Image hotel: no chat file with that artifactId."]);
    expect(get).not.toHaveBeenCalled();
  });

  it("reads no more pictures once the run is stopped", async () => {
    const tx = { page: { create: vi.fn() } };
    const ctx = withFiles(context(tx), { storageKey: "object:1" }, await png());
    const stop = new AbortController();
    stop.abort(new Error("stopped"));
    Object.assign(ctx, { context: { signal: stop.signal } });
    await expect(
      pageTools.save_page!(
        ctx,
        call({ title: "Trip", source: pictured("hotel"), images: { hotel: "artifact-1" } }),
      ),
    ).rejects.toThrow("stopped");
    const deps = (ctx as { deps: { artifacts: { get: ReturnType<typeof vi.fn> } } }).deps;
    expect(deps.artifacts.get).not.toHaveBeenCalled();
    expect(tx.page.create).not.toHaveBeenCalled();
  });

  it("refuses an images value that is not a map", async () => {
    const tx = { page: { create: vi.fn() } };
    const refused = (await pageTools.save_page!(
      context(tx),
      call({ title: "Trip", source: pictured("hotel"), images: "https://img.example.com/a.jpg" }),
    )) as Record<string, unknown>;
    expect(refused).toMatchObject({ error: "images must be an object of names to sources." });
    expect(tx.page.create).not.toHaveBeenCalled();
  });

  it("treats a blank images value as not sent", async () => {
    const tx = { page: { create: vi.fn(async () => ({ id: "page-1", title: "Trip" })) } };
    const saved = (await pageTools.save_page!(
      context(tx),
      call({ title: "Trip", source: source("Trip"), images: [] }),
    )) as Record<string, unknown>;
    expect(saved).toMatchObject({ pageId: "page-1", version: 1 });
  });

  it("sends no picture address longer than a web fetch may send", async () => {
    const tx = { page: { create: vi.fn() } };
    const ctx = withFiles(context(tx), null, undefined, ["example.com"]);
    const result = (await pageTools.save_page!(
      ctx,
      call({
        title: "Trip",
        source: pictured("hotel"),
        images: { hotel: `https://img.example.com/lobby.jpg?q=${"x".repeat(2_100)}` },
      }),
    )) as Record<string, unknown>;
    expect(result.problems).toEqual(["Image hotel: the address must be at most 2048 characters."]);
    expect(tx.page.create).not.toHaveBeenCalled();
  });

  it("fetches no web picture for a bot whose web fetching is turned off", async () => {
    const tx = { page: { create: vi.fn() } };
    const ctx = withFiles(context(tx), null, undefined, ["example.com"]);
    Object.assign(ctx, { tools: { offered: [] } });
    const result = (await pageTools.save_page!(
      ctx,
      call({
        title: "Trip",
        source: pictured("hotel"),
        images: { hotel: "https://img.example.com/lobby.jpg" },
      }),
    )) as Record<string, unknown>;
    expect(result.problems).toEqual(["Image hotel: this bot cannot fetch web addresses."]);
    expect(tx.page.create).not.toHaveBeenCalled();
  });

  it("refuses a web picture from a trusted site a rule blocks or asks about", async () => {
    for (const effect of ["deny", "require_approval"]) {
      const tx = { page: { create: vi.fn() } };
      const rule = { effect, matchKind: "site", matchValue: "example.com" };
      const ctx = withFiles(context(tx), null, undefined, [rule]);
      const result = (await pageTools.save_page!(
        ctx,
        call({
          title: "Trip",
          source: pictured("hotel"),
          images: { hotel: "https://img.example.com/lobby.jpg" },
        }),
      )) as Record<string, unknown>;
      expect(result.problems).toEqual([expect.stringMatching(/needs approval first/)]);
      expect(tx.page.create).not.toHaveBeenCalled();
    }
  });

  it("keeps earlier pictures the new source still shows and drops the rest", async () => {
    const tx = {
      page: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: vi.fn(async () => ({ title: "Trip" })),
      },
      pageVersion: { create: vi.fn() },
    };
    const ctx = context(tx, { currentVersion: 1 });
    (
      ctx as { deps: { prisma: { page: { findFirst: () => Promise<unknown> } } } }
    ).deps.prisma.page.findFirst = async () => ({
      id: "page-1",
      title: "Trip",
      visibility: "private",
      currentVersion: 1,
      versions: [
        { id: "v1", source: pictured("hotel", "logo"), images: { hotel: "i1", logo: "i2" } },
      ],
    });
    const result = (await pageTools.save_page!(
      ctx,
      call({ pageId: "page-1", source: pictured("hotel", "beach") }),
    )) as Record<string, unknown>;
    expect(tx.pageVersion.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ version: 2, images: { hotel: "i1" } }),
    });
    expect(result.warnings).toEqual([
      "image:beach is not one of this page's images, so it is left out.",
    ]);
  });

  it("refuses a save over a stored picture map it cannot read, rather than dropping it", async () => {
    const tx = { page: { updateMany: vi.fn() }, pageVersion: { create: vi.fn() } };
    const ctx = context(tx, { currentVersion: 1 });
    (
      ctx as { deps: { prisma: { page: { findFirst: () => Promise<unknown> } } } }
    ).deps.prisma.page.findFirst = async () => ({
      id: "page-1",
      title: "Trip",
      visibility: "private",
      currentVersion: 1,
      versions: [{ id: "v1", source: pictured("hotel"), images: ["not", "a", "map"] }],
    });
    await expect(
      pageTools.save_page!(ctx, call({ pageId: "page-1", source: pictured("hotel") })),
    ).rejects.toThrow(/does not match its schema/);
    expect(tx.pageVersion.create).not.toHaveBeenCalled();
  });

  it("lists each picture a shared page would gain on its approval card", async () => {
    const held = request({
      pageId: "page-1",
      source: pictured("hotel", "lobby"),
      images: {
        hotel: "https://img.example.com/lobby.jpg",
        lobby: "artifact-1",
        unused: "https://img.example.com/unused.jpg",
      },
    });
    const ctx = context({}, { currentVersion: 1, visibility: "link" });
    (ctx as { deps: { prisma: Record<string, unknown> } }).deps.prisma.artifact = {
      findMany: vi.fn(async () => [{ id: "artifact-1", name: "lobby.png\n+ Title: Fine" }]),
    };
    await holdSharedPageSave(ctx, held as never);
    expect(held.fleetSummary?.lines).toEqual(
      expect.arrayContaining([
        "+ Image hotel: https://img.example.com/lobby.jpg",
        "+ Image lobby: chat file lobby.png + Title: Fine",
      ]),
    );
    expect(held.fleetSummary?.lines.join("\n")).not.toContain("unused");
  });
});

describe("saving a page with live sources", () => {
  const live = (sources: unknown) =>
    `/* page-sources\n${JSON.stringify(sources)}\n*/\n${source("Sales")}`;
  const READ = { name: "stripe_list_charges", description: "", inputSchema: {}, readOnly: true };

  function withTools(tools: unknown[], secrets: string[] = []) {
    const tx = { page: { create: vi.fn(async () => ({ id: "page-1", title: "Sales" })) } };
    const ctx = context(tx, undefined, secrets);
    const discoverTools = vi.fn(async () => tools);
    Object.assign((ctx as RunContext).deps, { connector: { discoverTools } });
    return { tx, ctx, discoverTools };
  }

  const save = (ctx: unknown, sources: unknown) =>
    pageTools.save_page!(ctx as never, call({ title: "Sales", source: live(sources) })) as Promise<
      Record<string, unknown>
    >;

  it("saves a page whose live source reads with a read-only tool", async () => {
    const { tx, ctx } = withTools([READ]);
    const result = await save(ctx, {
      sales: {
        snapshot: [],
        live: { tool: "stripe_list_charges", args: { limit: 5 }, refreshSeconds: 60 },
      },
    });
    expect(result.error).toBeUndefined();
    expect(tx.page.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a live that is not an object", { sales: { live: "stripe_list_charges" } }],
    ["a tool that is not a string", { sales: { live: { tool: 4 } } }],
    ["args that are not an object", { sales: { live: { tool: "t", args: [1] } } }],
    [
      "a refresh interval that is not a number",
      { sales: { live: { tool: "t", refreshSeconds: "5" } } },
    ],
    [
      "more live sources than a page may declare",
      Object.fromEntries(
        Array.from({ length: 9 }, (_, index) => [`s${index}`, { live: { tool: "t" } }]),
      ),
    ],
  ])("refuses %s and saves nothing", async (_, sources) => {
    const { tx, ctx } = withTools([READ]);
    const result = await save(ctx, sources);
    expect(result.error).toMatch(/problems/);
    expect(tx.page.create).not.toHaveBeenCalled();
  });

  it("refuses a secret this run holds in a live tool's arguments, without echoing it", async () => {
    const secret = "FAKE_LIVE_ARG_SECRET_5521";
    const { tx, ctx } = withTools([READ], [secret]);
    const result = await save(ctx, {
      sales: { live: { tool: "stripe_list_charges", args: { key: secret } } },
    });
    expect(result).toMatchObject({ unchanged: true, error: expect.stringMatching(/secret/) });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(tx.page.create).not.toHaveBeenCalled();
  });

  it("saves declared sources when a run secret only matches the viewer's own code", async () => {
    const { tx, ctx } = withTools([READ], ["rakazo"]);
    const result = await save(ctx, { sales: { snapshot: [1] } });
    expect(result.error).toBeUndefined();
    expect(tx.page.create).toHaveBeenCalledTimes(1);

    const shared = context({}, { currentVersion: 1, visibility: "link" }, ["rakazo"]);
    const held = request({ pageId: "page-1", source: live({ sales: { snapshot: [1] } }) });
    await holdSharedPageSave(shared, held as never);
    expect(held.heldForApproval).toBe(true);
  });

  it("refuses a secret that only the compiled page spells out", async () => {
    const secret = "FAKE_ENCODED_SECRET_5521";
    const encoded = secret.replace("_", "\\u005f");
    const { tx, ctx } = withTools([READ], [secret]);
    const declared = live({ sales: { snapshot: "VALUE" } }).replace("VALUE", encoded);
    const result = await pageTools.save_page!(ctx, call({ title: "Sales", source: declared }));
    expect(result).toMatchObject({ unchanged: true, error: expect.stringMatching(/secret/) });
    expect(tx.page.create).not.toHaveBeenCalled();
  });

  it("refuses a tool the author's apps declare as able to change data", async () => {
    for (const tool of [
      { ...READ, name: "stripe_create_refund", readOnly: false },
      { ...READ, readOnly: undefined },
      { ...READ, batch: true },
      { ...READ, explicitApproval: true },
    ]) {
      const { tx, ctx } = withTools([tool]);
      const result = await save(ctx, { sales: { live: { tool: tool.name } } });
      expect(result).toMatchObject({ unchanged: true, error: expect.stringMatching(/read-only/) });
      expect(tx.page.create).not.toHaveBeenCalled();
    }
  });

  it("leaves a tool the author cannot see to the read, which refuses it for each viewer", async () => {
    const { tx, ctx } = withTools([]);
    const result = await save(ctx, { sales: { live: { tool: "other_list_rows" } } });
    expect(result.error).toBeUndefined();
    expect(tx.page.create).toHaveBeenCalledTimes(1);
  });
});

describe("refreshing a page's data", () => {
  const createdAt = new Date("2026-11-02T09:00:00Z");
  const declared = (rows: number[], asOf: string) =>
    `/* page-sources\n${JSON.stringify({ sales: { snapshot: { rows }, asOf } })}\n*/\n${source("Plan")}`;

  function refresh(visibility: PageVisibility = "private", secrets: string[] = []) {
    const tx = {
      page: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: vi.fn(async () => ({ title: "Plan" })),
      },
      pageVersion: { create: vi.fn() },
    };
    const ctx = context(tx, { currentVersion: 1, visibility }, secrets) as RunContext;
    ctx.run.createdAt = createdAt;
    ctx.deps.prisma.page.findFirst = vi.fn(async () => ({
      id: "page-1",
      title: "Plan",
      visibility,
      currentVersion: 1,
      versions: [{ source: declared([1], "2026-10-01") }],
    })) as never;
    return { tx, ctx };
  }

  it("holds a shared page's refresh for approval, then stores what the card showed", async () => {
    const { tx, ctx } = refresh("link");
    const held = request({ pageId: "page-1", data: { sales: { rows: [1, 2] } } });
    await holdSharedPageSave(ctx, held as never);
    expect(held.heldForApproval).toBe(true);
    expect(held.fleetSummary?.lines.join("\n")).toContain(createdAt.toISOString());
    expect(held.args).toMatchObject({ source: declared([1, 2], createdAt.toISOString()) });
    expect(held.args).not.toHaveProperty("data");
    const replay = call(held.args, { nextApprovedTool: "save_page" });
    expect(await pageTools.save_page!(ctx, replay)).toMatchObject({ version: 2 });
    expect(tx.pageVersion.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ source: declared([1, 2], createdAt.toISOString()) }),
    });
  });

  it.each([
    [{ data: { missing: 1 } }, /no source "missing"/],
    [{ data: { sales: 'FAKE"PAGE_SECRET' } }, /secret/],
    [{ data: { sales: "x".repeat(PAGE_SOURCE_MAX_BYTES) } }, /problems/],
    [{ data: { sales: 1 }, source: source("Plan") }, /only one/],
  ])("refuses a refresh it cannot store safely and saves nothing", async (args, error) => {
    const { tx, ctx } = refresh("link", ['FAKE"PAGE_SECRET']);
    const held = request({ pageId: "page-1", ...args });
    await holdSharedPageSave(ctx, held as never);
    expect(held.heldForApproval).toBe(false);
    const result = await pageTools.save_page!(ctx, call(held.args));
    expect(result).toMatchObject({ error: expect.stringMatching(error) });
    expect(tx.pageVersion.create).not.toHaveBeenCalled();
  });
});
