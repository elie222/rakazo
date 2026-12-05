import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import { HistoryReadInputSchema, HistorySearchInputSchema } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { RememberInputSchema } from "../../tools/builtin-conversation.tool-definition.js";
import { memoryTools, withoutBlankFields } from "./run-tools-memory.js";

describe("history tool arguments", () => {
  it("treats blank and null optional fields as not given", () => {
    expect(
      HistorySearchInputSchema.parse(
        withoutBlankFields({ queries: ["Aurora"], botId: "", before: " ", query: null }),
      ),
    ).toEqual({ queries: ["Aurora"] });
    expect(
      HistoryReadInputSchema.parse(
        withoutBlankFields({
          messageId: "cmw3l7emsa1sfb5bml8d0doe0",
          linkedRunId: "",
          threadId: "",
        }),
      ),
    ).toEqual({ messageId: "cmw3l7emsa1sfb5bml8d0doe0" });
  });
});

it.each(["isolated", "shared"])(
  "applies outside-input protections to explicit recall in %s scope",
  async (scope) => {
    const response = { ok: true, value: [{ memory: "A shared preference", score: 1 }] };
    const ctx = {
      runId: "run-1",
      bot: { id: "bot-1" },
      thread: { historyCompactedUpToSeq: null },
      context: {},
      state: { tainted: false },
      memory: { scope, semantic: { recall: vi.fn(async () => response) } },
      deps: { prisma: { run: { updateMany: vi.fn(async () => ({ count: 1 })) } } },
    };
    expect(
      await memoryTools.recall_memory!(ctx as never, { args: { query: "preference" } } as never),
    ).toEqual(response);
    expect(ctx.state.tainted).toBe(true);
  },
);

it.each(["Provider-generated context", ""])(
  "records reflection exposure only for a nonempty answer: %j",
  async (text) => {
    const ctx = {
      runId: "run-1",
      bot: { id: "bot-1" },
      context: {},
      state: { tainted: false },
      memory: {
        scope: "isolated",
        semantic: { reflect: vi.fn(async () => ({ ok: true, value: text })) },
      },
      deps: { prisma: { run: { updateMany: vi.fn(async () => ({ count: 1 })) } } },
    };
    await memoryTools.reflect_memory!(ctx as never, { args: { query: "Question" } } as never);
    expect(ctx.state.tainted).toBe(Boolean(text));
  },
);

describe("deleting a shared memory document", () => {
  const del = (path: string, documents: Array<{ id: string; path: string }>, removed = true) => {
    const memory = {
      read: vi.fn(async () => ({ documents })),
      remove: vi.fn(async () => ({ removed })),
    };
    const ctx = { context: { spaceId: "space-1" }, deps: { memory } };
    const result = memoryTools.delete_shared_memory!(
      ctx as never,
      { args: { path }, finish: (value: unknown) => value } as never,
    );
    return { memory, result };
  };

  it("removes exactly the document it read", async () => {
    const { memory, result } = del(" team.md ", [{ id: "doc-1", path: "team.md" }]);
    await expect(result).resolves.toEqual({ ok: true, path: "team.md" });
    expect(memory.read).toHaveBeenCalledWith(
      { scope: "user", path: "team.md" },
      { spaceId: "space-1" },
    );
    expect(memory.remove).toHaveBeenCalledWith(
      { id: "doc-1", scope: "user", path: "team.md" },
      { spaceId: "space-1" },
    );
  });

  it("keeps the index document, which is edited instead", async () => {
    const { memory, result } = del("MEMORY.md", [{ id: "doc-1", path: "MEMORY.md" }]);
    await expect(result).resolves.toEqual({
      error: "MEMORY.md cannot be deleted; edit its content instead.",
    });
    expect(memory.remove).not.toHaveBeenCalled();
  });

  it("says when no document has that name", async () => {
    const { memory, result } = del("gone.md", []);
    await expect(result).resolves.toEqual({ error: "No shared memory document named gone.md." });
    expect(memory.remove).not.toHaveBeenCalled();
  });

  it("says when the document was deleted before it was removed", async () => {
    const { result } = del("team.md", [{ id: "doc-1", path: "team.md" }], false);
    await expect(result).resolves.toEqual({
      error: "team.md was already deleted.",
    });
  });
});

describe("remembering in another private memory document", () => {
  const remember = (args: Record<string, unknown>, documents: unknown[]) => {
    const memory = {
      read: vi.fn(async () => ({ documents })),
      commit: vi.fn(async () => ({})),
    };
    const ctx = {
      runId: "run-1",
      run: { userId: "user-1" },
      bot: { id: "bot-1" },
      thread: { id: "thread-1" },
      context: {},
      deps: {
        memory,
        now: () => new Date("2026-03-05T23:30:00Z"),
        prisma: { user: { findUnique: async () => ({ timezone: "Pacific/Auckland" }) } },
      },
    };
    const result = memoryTools.remember!(
      ctx as never,
      { args, finish: (value: unknown) => value } as never,
    );
    return { memory, result };
  };

  it("edits one entry and leaves the rest of the document", async () => {
    const { memory, result } = remember(
      {
        path: "USER.md",
        operations: [
          { action: "replace", old_text: "Lives in Paris", content: "- Lives in Berlin" },
        ],
      },
      [{ path: "USER.md", content: "# User\n- Lives in Paris\n- Likes tea\n", revision: 3 }],
    );
    await expect(result).resolves.toEqual({ ok: true });
    expect(memory.read).toHaveBeenCalledWith({ scope: "bot", botId: "bot-1", path: "USER.md" }, {});
    expect(memory.commit).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "USER.md",
        content: "# User\n- Lives in Berlin (saved 2026-03-06)\n- Likes tea\n",
        expectedRevision: 3,
      }),
      {},
    );
  });

  it("edits the Space's shared memory again after a concurrent save", async () => {
    const { memory, result } = remember(
      { shared: true, operations: [{ action: "add", content: "Invoices go to Dana." }] },
      [{ path: "MEMORY.md", content: "# Team\n", revision: 2 }],
    );
    memory.commit.mockRejectedValueOnce(new MemoryRevisionConflictError());
    await expect(result).resolves.toEqual({ ok: true });
    expect(memory.read).toHaveBeenCalledWith({ scope: "user", path: "MEMORY.md" }, {});
    expect(memory.commit).toHaveBeenCalledTimes(2);
    expect(memory.commit).toHaveBeenLastCalledWith(
      {
        scope: "user",
        path: "MEMORY.md",
        content: "# Team\nInvoices go to Dana. (saved 2026-03-06)\n",
        expectedRevision: 2,
        sourceRunId: "run-1",
        sourceThreadId: "thread-1",
      },
      {},
    );
  });

  it("says an added fact was already saved instead of reporting a plain success", async () => {
    const { memory, result } = remember(
      { operations: [{ action: "add", content: "Invoices go to Dana." }] },
      [{ path: "MEMORY.md", content: "Invoices go to Dana. (saved 2026-02-01)\n", revision: 4 }],
    );
    await expect(result).resolves.toEqual({
      ok: true,
      alreadySaved: ["Invoices go to Dana."],
      note: expect.stringContaining("already had"),
    });
    expect(memory.commit).not.toHaveBeenCalled();
  });

  it("stamps a temporary entry with its end", async () => {
    const { memory, result } = remember(
      {
        operations: [
          { action: "add", content: "No visits to the flat.", until: "2026-03-19" },
          {
            action: "add",
            content: "Quote 7 days for delivery.",
            until: "the courier backlog clears",
          },
        ],
      },
      [{ path: "MEMORY.md", content: "", revision: 1 }],
    );
    await expect(result).resolves.toEqual({ ok: true });
    expect(memory.commit).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          "No visits to the flat. (saved 2026-03-06, ends 2026-03-19)\nQuote 7 days for delivery. (saved 2026-03-06, ends when the courier backlog clears)\n",
      }),
      {},
    );
  });
});

describe("remember arguments", () => {
  const issues = (operation: Record<string, unknown>) =>
    RememberInputSchema.safeParse({ operations: [operation] }).error?.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
  const replaceNeedsContent =
    "replace needs content, the entry's new text. Use remove to drop an entry.";

  it("requires content for replace and names the field", () => {
    for (const content of [undefined, ""]) {
      expect(issues({ action: "replace", old_text: "Lives in Paris", content })).toEqual([
        { path: "operations.0.content", message: replaceNeedsContent },
      ]);
    }
  });

  it("accepts each action with the fields it needs", () => {
    for (const operation of [
      {
        action: "add",
        content: "Works at Combient.",
        topic: "Work",
        kind: "profile",
        importance: "critical",
        until: "2026-03-19",
      },
      { action: "replace", id: "b1", content: "Lives in Berlin.", kind: "log", importance: "low" },
      { action: "replace", old_text: "Paris", content: "Lives in Berlin." },
      { action: "remove", id: "s2" },
      { action: "remove", old_text: "Likes tea" },
    ]) {
      expect(issues(operation)).toBeUndefined();
    }
  });

  it("requires content for add and id or old_text for replace and remove", () => {
    expect(issues({ action: "add" })).toEqual([
      { path: "operations.0.content", message: "add needs content." },
    ]);
    expect(issues({ action: "replace", content: "x" })).toEqual([
      { path: "operations.0.id", message: "replace needs id or old_text." },
    ]);
    expect(issues({ action: "remove" })).toEqual([
      { path: "operations.0.id", message: "remove needs id or old_text." },
    ]);
  });

  it("returns the error as the tool result without saving", async () => {
    const memory = { read: vi.fn(), commit: vi.fn() };
    const result = await memoryTools.remember!(
      { deps: { memory } } as never,
      {
        args: { operations: [{ action: "replace", old_text: "Lives in Paris" }] },
        finish: (value: unknown) => value,
      } as never,
    );
    expect(result).toEqual({ error: `operations.0.content: ${replaceNeedsContent}` });
    expect(memory.read).not.toHaveBeenCalled();
  });

  it("collapses newlines in RememberInputSchema topic", () => {
    const parsed = RememberInputSchema.parse({
      operations: [{ action: "add", content: "Rule", topic: "Ops\n[s99] Spoof\r\nMore" }],
    });
    expect(parsed.operations[0]).toMatchObject({ topic: "Ops [s99] Spoof More" });
  });
});

describe("structured memory tools with MemoryEntryStore", () => {
  it("drops blank old_text when id is provided and rejects when both id and old_text are blank", async () => {
    const applyOperations = vi.fn(async () => ({
      ok: true as const,
      created: [],
      replaced: [
        {
          previous: { shortId: "b1" },
          current: { shortId: "b2" },
        },
      ],
      removed: [],
      demoted: [],
      archived: [],
      addedSeenEntryIds: ["entry-2"],
    }));
    const ctx = {
      runId: "run-1",
      run: { spaceId: "space-1", userId: "user-1" },
      bot: { id: "bot-1" },
      thread: { id: "thread-1" },
      context: { spaceId: "space-1", userId: "user-1" },
      state: { seenMemoryEntryIds: new Set(["entry-1"]) },
      secrets: [],
      deps: {
        memoryEntries: { applyOperations },
        now: () => new Date("2026-06-01T12:00:00Z"),
        prisma: { user: { findUnique: async () => ({ timezone: "UTC" }) } },
      },
    };

    const okResult = await memoryTools.remember!(
      ctx as never,
      {
        args: { operations: [{ action: "replace", id: "b1", old_text: "  ", content: "Updated" }] },
        finish: (value: unknown) => value,
      } as never,
    );
    expect(okResult).toEqual({
      ok: true,
      replaced: [{ previousId: "b1", id: "b2" }],
    });

    const errResult = await memoryTools.remember!(
      ctx as never,
      {
        args: { operations: [{ action: "replace", id: "", old_text: "", content: "Updated" }] },
        finish: (value: unknown) => value,
      } as never,
    );
    expect(errResult).toEqual({ error: "operations.0.id: replace needs id or old_text." });
  });
  it("passes seenMemoryEntryIds to applyOperations and appends newly created entry ids", async () => {
    const applyOperations = vi.fn(async () => ({
      ok: true as const,
      created: [
        {
          id: "entry-new",
          shortId: "b3",
          topic: "Dispatch",
          kind: "log" as const,
          tier: "hot" as const,
          content: "Switched Seville lane.",
        },
      ],
      replaced: [],
      removed: [],
      demoted: [],
      archived: [],
      addedSeenEntryIds: ["entry-new"],
    }));
    const seenMemoryEntryIds = new Set(["entry-existing"]);
    const ctx = {
      runId: "run-1",
      run: { spaceId: "space-1", userId: "user-1" },
      bot: { id: "bot-1" },
      thread: { id: "thread-1" },
      context: { spaceId: "space-1", userId: "user-1" },
      state: { seenMemoryEntryIds },
      secrets: [],
      deps: {
        memoryEntries: { applyOperations },
        now: () => new Date("2026-06-01T12:00:00Z"),
        prisma: { user: { findUnique: async () => ({ timezone: "UTC" }) } },
      },
    };

    const result = await memoryTools.remember!(
      ctx as never,
      {
        args: {
          operations: [
            {
              action: "add",
              content: "Switched Seville lane.",
              topic: "Dispatch",
              kind: "log",
              importance: "critical",
            },
          ],
        },
        finish: (value: unknown) => value,
      } as never,
    );

    expect(applyOperations).toHaveBeenCalledWith(
      expect.objectContaining({
        spaceId: "space-1",
        userId: "user-1",
        botId: "bot-1",
        scope: "bot",
        seenEntryIds: seenMemoryEntryIds,
      }),
    );
    expect(seenMemoryEntryIds.has("entry-new")).toBe(true);
    expect(result).toEqual({
      ok: true,
      created: [
        {
          id: "b3",
          topic: "Dispatch",
          kind: "log",
          tier: "hot",
          content: "Switched Seville lane.",
        },
      ],
    });
  });

  it("search_memory adds hit ids to seenMemoryEntryIds, tags archived entries, and records hits asynchronously", async () => {
    const searchEntries = vi.fn(async () => ({
      hits: [
        {
          entry: {
            id: "cold-1",
            shortId: "b9",
            scope: "bot",
            topic: "Finance",
            tier: "cold",
            kind: "profile",
            importance: 95,
            content: "Audit threshold is 5000 EUR.",
            savedDate: "2026-01-10",
            expiresAt: null,
            endsWhen: null,
          },
          score: 10,
          archived: false,
          expiresAt: null,
          endsWhen: null,
        },
        {
          entry: {
            id: "arch-1",
            shortId: "s4",
            scope: "user",
            topic: "Operations",
            tier: "archived",
            kind: "profile",
            importance: 60,
            content: "Temporary freeze on dock 2.",
            savedDate: "2026-02-01",
            expiresAt: "2026-02-15",
            endsWhen: null,
          },
          score: 6,
          archived: true,
          expiresAt: "2026-02-15",
          endsWhen: null,
        },
      ],
      coldTopics: [{ topic: "Finance", count: 4 }],
      totalColdCount: 4,
    }));
    const recordHits = vi.fn(async () => undefined);
    const seenMemoryEntryIds = new Set<string>();
    const now = new Date("2026-06-01T12:00:00Z");
    const ctx = {
      run: { spaceId: "space-1", userId: "user-1" },
      bot: { id: "bot-1" },
      context: {},
      state: { seenMemoryEntryIds },
      secrets: [],
      deps: {
        memoryEntries: { searchEntries, recordHits },
        now: () => now,
      },
    };

    const result = (await memoryTools.search_memory!(
      ctx as never,
      {
        args: { topic: "Finance", query: "5000", scope: "all", limit: 10 },
        finish: (value: unknown) => value,
      } as never,
    )) as { hits: Array<Record<string, unknown>>; totalColdCount: number };

    expect(searchEntries).toHaveBeenCalledWith({
      spaceId: "space-1",
      botId: "bot-1",
      topic: "Finance",
      query: "5000",
      scope: "all",
      limit: 10,
    });
    expect([...seenMemoryEntryIds]).toEqual(["cold-1", "arch-1"]);
    expect(recordHits).toHaveBeenCalledWith(["cold-1", "arch-1"], now);
    expect(result.hits[0]).toMatchObject({
      id: "b9",
      scope: "bot",
      tier: "cold",
      importance: "critical",
      content: "Audit threshold is 5000 EUR.",
    });
    expect(result.hits[1]).toMatchObject({
      id: "s4",
      scope: "shared",
      tier: "archived",
      status: "[archived, ended 2026-02-15]",
    });
  });

  it("delete_shared_memory atomically removes doc and MemoryEntry rows via MemoryEntryStore", async () => {
    const removeDocumentWithEntries = vi.fn(async () => ({ removed: true, count: 2 }));
    const fallbackRemove = vi.fn(async () => ({ removed: true }));
    const ctx = {
      context: { spaceId: "space-1" },
      deps: {
        memory: {
          read: vi.fn(async () => ({ documents: [{ id: "doc-1", path: "team.md" }] })),
          remove: fallbackRemove,
        },
        memoryEntries: { removeDocumentWithEntries },
      },
    };

    const result = await memoryTools.delete_shared_memory!(
      ctx as never,
      { args: { path: "team.md" }, finish: (value: unknown) => value } as never,
    );

    expect(result).toEqual({ ok: true, path: "team.md" });
    expect(fallbackRemove).not.toHaveBeenCalled();
    expect(removeDocumentWithEntries).toHaveBeenCalledWith({
      id: "doc-1",
      spaceId: "space-1",
      scope: "user",
      botId: null,
      documentPath: "team.md",
    });

    removeDocumentWithEntries.mockResolvedValueOnce({ removed: false, count: 0 });
    const missing = await memoryTools.delete_shared_memory!(
      ctx as never,
      { args: { path: "team.md" }, finish: (value: unknown) => value } as never,
    );
    expect(missing).toEqual({ error: "team.md was already deleted." });
  });

  it("includes alreadySaved and note when remember via MemoryEntryStore finds an existing fact", async () => {
    const applyOperations = vi.fn(async () => ({
      ok: true as const,
      created: [],
      replaced: [],
      removed: [],
      demoted: [],
      archived: [],
      addedSeenEntryIds: ["entry-1"],
      alreadySaved: ["Lives in Lisbon."],
    }));
    const ctx = {
      runId: "run-1",
      run: { userId: "user-1" },
      bot: { id: "bot-1" },
      thread: { id: "thread-1" },
      context: { spaceId: "space-1", userId: "user-1" },
      state: { seenMemoryEntryIds: new Set<string>() },
      deps: {
        memory: { read: vi.fn(), commit: vi.fn(), search: vi.fn(), remove: vi.fn() },
        memoryEntries: { applyOperations },
        now: () => new Date("2026-12-05T12:00:00Z"),
        prisma: { user: { findUnique: async () => ({ timezone: "UTC" }) } },
      },
    };

    const result = await memoryTools.remember!(
      ctx as never,
      {
        args: { operations: [{ action: "add", content: "Lives in Lisbon." }] },
        finish: (value: unknown) => value,
      } as never,
    );

    expect(result).toEqual({
      ok: true,
      alreadySaved: ["Lives in Lisbon."],
      note: "Memory already had these entries, so they were not added again. Keep the existing entries.",
    });
  });

  it("does not mark secret-redacted search_memory hits as seen in seenMemoryEntryIds", async () => {
    const searchEntries = vi.fn(async () => ({
      hits: [
        {
          entry: {
            id: "secret-hit",
            shortId: "b10",
            scope: "bot",
            topic: "Auth",
            tier: "cold",
            kind: "profile",
            importance: 95,
            content: "Backup API token is super-secret-xyz.",
            savedDate: "2026-01-10",
            expiresAt: null,
            endsWhen: null,
          },
          score: 10,
          archived: false,
          expiresAt: null,
          endsWhen: null,
        },
        {
          entry: {
            id: "visible-hit",
            shortId: "b11",
            scope: "bot",
            topic: "General",
            tier: "cold",
            kind: "profile",
            importance: 60,
            content: "Prefers dark mode.",
            savedDate: "2026-01-10",
            expiresAt: null,
            endsWhen: null,
          },
          score: 5,
          archived: false,
          expiresAt: null,
          endsWhen: null,
        },
      ],
      coldTopics: [],
      totalColdCount: 2,
    }));
    const recordHits = vi.fn(async () => undefined);
    const seenMemoryEntryIds = new Set<string>();
    const ctx = {
      bot: { id: "bot-1" },
      run: { spaceId: "space-1" },
      context: { spaceId: "space-1" },
      secrets: ["super-secret-xyz"],
      state: { seenMemoryEntryIds },
      deps: { memoryEntries: { searchEntries, recordHits }, now: () => new Date() },
    };

    const result = (await memoryTools.search_memory!(
      ctx as never,
      { args: { query: "token" }, finish: (value: unknown) => value } as never,
    )) as { hits: Array<{ content: string }> };

    expect(seenMemoryEntryIds.has("secret-hit")).toBe(false);
    expect(seenMemoryEntryIds.has("visible-hit")).toBe(true);
    expect(recordHits).toHaveBeenCalledWith(["visible-hit"], expect.any(Date));
    expect(result.hits[0]?.content).not.toContain("super-secret-xyz");
    expect(result.hits[1]?.content).toBe("Prefers dark mode.");
  });

  it("queries shared docs without botId, enforces limit, and redacts secrets in fallback search", async () => {
    const search = vi.fn(async (req: { scope: string; botId?: string }) => {
      if (req.scope === "user") {
        return [
          { path: "MEMORY.md", snippet: "Shared token super-secret-xyz rule", score: 1 },
          { path: "USER.md", snippet: "Second shared match", score: 1 },
        ];
      }
      return [{ path: "MEMORY.md", snippet: "Bot match", score: 1 }];
    });

    const ctx = {
      bot: { id: "bot-1" },
      run: { spaceId: "space-1" },
      context: { spaceId: "space-1" },
      secrets: ["super-secret-xyz"],
      state: {},
      deps: { memory: { search } },
    };

    await memoryTools.search_memory!(
      ctx as never,
      { args: { query: "rule", scope: "shared" }, finish: (value: unknown) => value } as never,
    );
    expect(search).toHaveBeenCalledWith({ query: "rule", scope: "user" }, { spaceId: "space-1" });

    search.mockClear();
    const allRes = (await memoryTools.search_memory!(
      ctx as never,
      { args: { query: "rule", limit: 2 }, finish: (value: unknown) => value } as never,
    )) as { hits: Array<{ snippet: string }> };

    expect(search).toHaveBeenCalledWith(
      { query: "rule", scope: "bot", botId: "bot-1" },
      { spaceId: "space-1" },
    );
    expect(search).toHaveBeenCalledWith({ query: "rule", scope: "user" }, { spaceId: "space-1" });
    expect(allRes.hits).toHaveLength(2);
    expect(allRes.hits.map((h) => h.snippet).join("\n")).not.toContain("super-secret-xyz");
  });
});
