import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import { HistoryReadInputSchema, HistorySearchInputSchema } from "@rakazo/contracts";
import { locationSecrets } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { MAX_RECALLED_MEMORY_CHARS } from "../../memory/recalled-memory.js";
import { savedSecrets } from "../../routines/script-source.js";
import { RememberInputSchema } from "../../tools/builtin-conversation.tool-definition.js";
import { memoryTools, withoutBlankFields } from "./run-tools-memory.js";
import { ARCHIVE_EDIT_REFUSAL, PRIVATE_BOT_MEMORY_REFUSAL } from "./run-tools-memory.prompt.js";

describe("history tool arguments", () => {
  it("restricts script inspection to the same trusted chat and pages source on demand", async () => {
    const entry = {
      source: `${"a".repeat(3000)}tail`,
      runId: "r",
      calls: [],
      outcome: "returned",
      inputBytes: 0,
      outputBytes: 0,
      durationMs: 5,
      replay: false,
    };
    const read = vi.fn(async () => ({ runId: "r" }));
    const ctx = {
      deps: {
        prisma: {
          message: { findFirst: read },
          run: { findFirst: async () => ({ task: { codeModeActivity: JSON.stringify([entry]) } }) },
        },
      },
      secrets: [],
      state: { tainted: false },
      run: { threadId: "here", spaceId: "space", userId: "owner" },
      source: { myChatsAllowed: true },
      trust: { receivedOutsideMessage: vi.fn(async () => false) },
    };
    const inspect = (args: object) =>
      memoryTools.read_history!(
        ctx as never,
        {
          name: "read_history",
          args: { messageId: "row", scriptIndex: 0, ...args },
          finish: (v: unknown) => v,
        } as never,
      );
    expect(await inspect({ threadId: "other" })).toEqual({ available: false });
    ctx.trust.receivedOutsideMessage.mockResolvedValueOnce(true);
    expect(await inspect({})).toEqual({ available: false });
    expect(read).not.toHaveBeenCalled();
    for (const threadId of ["", "  ", null]) {
      expect(await inspect({ threadId, sourceOffset: 3000 })).toMatchObject({
        codeModeInspection: true,
        source: "tail",
      });
    }
    expect(await inspect({ sourceOffset: 3000 })).toMatchObject({
      source: "tail",
      nextOffset: null,
      untrusted: true,
    });
  });
  it("tells nothing about short saved values, however many scripts the bot asks for", async () => {
    const values: Record<string, string> = {
      card: JSON.stringify({ number: "4242424242424242", cvc: "737", expMonth: 1, expYear: 2030 }),
      login: JSON.stringify({
        fields: [
          { label: "User", hidden: false, value: "visible-737" },
          { label: "PIN", hidden: true, value: "0737" },
        ],
      }),
    };
    const vault = {
      spaceSettingOverride: { findUnique: async () => null },
      vaultCredential: {
        findMany: vi.fn(async () =>
          Object.keys(values).map((type) => ({ auth: { type }, ciphertext: type, name: type })),
        ),
      },
    };
    const secrets = await savedSecrets(
      vault as never,
      { load: async (type: string) => values[type]! },
      { spaceId: "space", userId: "owner" },
    );
    expect(secrets).toContain("4242424242424242");
    vault.vaultCredential.findMany.mockClear();
    // Each script lists the half of all codes with one bit set, or unset: which are withheld would
    // spell out the saved one.
    const codes = Array.from({ length: 1000 }, (_, code) => code);
    const sources = Array.from({ length: 20 }, (_, index) => {
      const half = codes.filter((code) => ((code >> (index >> 1)) & 1) === index % 2);
      return `return ${JSON.stringify(half.map((code) => String(code).padStart(3, "0")))}`;
    });
    sources.push("return ['0736', '0737', 'visible-737']");
    const entries = sources.map((source) => ({
      source,
      runId: "r",
      calls: [],
      outcome: "returned",
      inputBytes: 0,
      outputBytes: 0,
      durationMs: 5,
      replay: false,
    }));
    const ctx = {
      deps: {
        prisma: {
          ...vault,
          message: { findFirst: async () => ({ runId: "r" }) },
          run: { findFirst: async () => ({ task: { codeModeActivity: JSON.stringify(entries) } }) },
        },
      },
      secrets,
      state: { tainted: false },
      run: { threadId: "here", spaceId: "space", userId: "owner" },
      source: { myChatsAllowed: true },
      trust: { receivedOutsideMessage: async () => false },
    };
    for (const [scriptIndex, source] of sources.entries())
      expect(
        await memoryTools.read_history!(
          ctx as never,
          {
            name: "read_history",
            args: { messageId: "row", scriptIndex },
            finish: (value: unknown) => value,
          } as never,
        ),
      ).toMatchObject({ source: source.slice(0, 3000) });
    expect(vault.vaultCredential.findMany).not.toHaveBeenCalled();
  });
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

it("recalls current notes from the authorized member, excluding secrets, ended notes and archives", async () => {
  const read = vi.fn(async ({ scope, memberUserId }: { scope: string; memberUserId?: string }) => ({
    documents:
      scope === "member" && memberUserId === "person"
        ? [
            {
              path: "MEMORY.md",
              content:
                "Route east secret-token-123 (saved 2026-01-01)\nRoute west (saved 2026-01-01, ends 2026-01-02)",
            },
            { path: "ARCHIVE.md", content: "Route south" },
          ]
        : [],
  }));
  const ctx = {
    bot: { id: "bot" },
    privateMemberUserId: "person",
    context: {},
    memory: { native: true },
    tools: { disabled: new Set(["read_memory_archive"]) },
    state: { outsideText: "" },
    secrets: ["secret-token-123"],
    deps: { memory: { read }, now: () => new Date("2026-02-01") },
  };
  const recall = (args: unknown) =>
    memoryTools.recall_memory!(ctx as never, { args, finish: (r: unknown) => r } as never);
  const result = await recall({ query: "route" });
  expect(result).toMatchObject({
    ok: true,
    value: [{ scope: "member", memory: expect.stringContaining("Route east") }],
  });
  expect(JSON.stringify(result)).not.toContain("secret-token-123");
  expect(ctx.state.outsideText).toContain("route east");
  read.mockClear();
  expect(await recall({ past: true })).toHaveProperty("error");
  expect(read).not.toHaveBeenCalled();
});

it.each(["isolated", "shared"])(
  "records explicit recall in outsideText in %s scope",
  async (scope) => {
    const response = { ok: true, value: [{ memory: "A shared preference", score: 1 }] };
    const ctx = {
      runId: "run-1",
      secrets: [],
      bot: { id: "bot-1" },
      thread: { historyCompactedUpToSeq: null },
      context: {},
      state: { outsideText: "" },
      memory: { scope, semantic: { recall: vi.fn(async () => response) } },
      deps: { prisma: { run: { updateMany: vi.fn(async () => ({ count: 1 })) } } },
    };
    expect(
      await memoryTools.recall_memory!(ctx as never, { args: { query: "preference" } } as never),
    ).toEqual(response);
    expect(ctx.state.outsideText).toContain("a shared preference");
  },
);

it.each(["Provider-generated context", ""])(
  "records reflection in outsideText only for a nonempty answer: %j",
  async (text) => {
    const ctx = {
      runId: "run-1",
      secrets: [],
      bot: { id: "bot-1" },
      context: {},
      state: { outsideText: "" },
      memory: {
        scope: "isolated",
        semantic: { reflect: vi.fn(async () => ({ ok: true, value: text })) },
      },
      deps: { prisma: { run: { updateMany: vi.fn(async () => ({ count: 1 })) } } },
    };
    await memoryTools.reflect_memory!(ctx as never, { args: { query: "Question" } } as never);
    expect(Boolean(ctx.state.outsideText)).toBe(Boolean(text));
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

describe("reading the memory archive", () => {
  it("reads member, bot, and shared archives and redacts secrets", async () => {
    const memory = {
      read: vi.fn(async ({ scope }: { scope: string }) => ({
        documents:
          scope === "bot"
            ? [{ content: "Old broker Vega Freight (VF-2026-Q3) secret-token-123." }]
            : scope === "user"
              ? [{ content: "Ended shared rule." }]
              : [{ content: "Ended private note." }],
      })),
    };
    const ctx = {
      bot: { id: "bot-1" },
      context: { spaceId: "space-1" },
      deps: { memory },
      privateMemberUserId: "member-1",
      secrets: ["secret-token-123"],
    };
    const result = await memoryTools.recall_memory!(
      { ...ctx, memory: { native: true }, tools: { disabled: new Set() } } as never,
      { args: { past: true }, finish: (value: unknown) => value } as never,
    );
    expect(result).toMatchObject({
      content: expect.stringContaining("VF-2026-Q3"),
    });
    expect((result as { content: string }).content).toContain("Ended private note.");
    expect((result as { content: string }).content).toContain("Ended shared rule.");
    expect((result as { content: string }).content).not.toContain("secret-token-123");
  });

  it("redacts secrets before truncating oversized archives and rejects oversized queries", async () => {
    const secret = "SECRET-BOUNDARY-TOKEN-99999999";
    const padded = `${"a".repeat(7975)}${secret}${"b".repeat(200)}`;
    const memory = {
      read: vi.fn(async ({ scope }: { scope: string }) => ({
        documents: scope === "bot" ? [{ content: padded }] : [],
      })),
    };
    const ctx = {
      bot: { id: "bot-1" },
      context: { spaceId: "space-1" },
      deps: { memory },
      secrets: [secret],
    };
    const truncated = (await memoryTools.recall_memory!(
      { ...ctx, memory: { native: true }, tools: { disabled: new Set() } } as never,
      { args: { past: true }, finish: (value: unknown) => value } as never,
    )) as { content: string; truncated?: boolean };
    expect(truncated.truncated).toBe(true);
    expect(truncated.content).not.toContain("SECRET-BOUNDARY");

    memory.read.mockClear();
    const rejected = await memoryTools.recall_memory!(
      { ...ctx, memory: { native: true }, tools: { disabled: new Set() } } as never,
      { args: { past: true, query: "x".repeat(501) }, finish: (value: unknown) => value } as never,
    );
    expect(rejected).toMatchObject({ error: expect.stringContaining("500") });
    expect(memory.read).not.toHaveBeenCalled();
  });
});

describe("remembering in another private memory document", () => {
  const remember = (
    args: Record<string, unknown>,
    documents: unknown[],
    secrets: string[] = [],
    extra: Record<string, unknown> = {},
  ) => {
    const memory = {
      read: vi.fn(async () => ({ documents })),
      commit: vi.fn(async () => ({})),
    };
    const ctx = {
      trust: { loadApprovalRules: async () => [] },
      ...extra,
      secrets,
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

  it("ranks only current visible notes from this bot's index alongside ordinary memories", async () => {
    const copies = new Map<string, string[]>();
    const semantic = {
      indexNotes: true,
      save: async ({ botId, content }: { botId: string; content: string }) => {
        copies.set(botId, [...(copies.get(botId) ?? []), content]);
        return { ok: true };
      },
      recall: async ({ botId }: { botId: string }) => ({
        ok: true,
        value: (botId === "bot-1" ? ["Ordinary"] : (copies.get(botId) ?? [])).map((memory) => ({
          memory,
          score: 1,
        })),
      }),
    };
    const options = {
      memory: { native: true, scope: "shared", semantic },
      tools: { disabled: new Set(), offered: [{ name: "save_memory" }] },
    };
    const operations = ["Paris", "Berlin", "Hidden detail"].map((content) => ({
      action: "add",
      content,
    }));
    await expect(remember({ operations }, [], [], options).result).resolves.toMatchObject({
      ok: true,
    });
    const home = "Berlin (saved 2026-03-06)";
    const read = async ({ scope }: { scope: string }) => ({
      documents: scope === "bot" ? [{ path: "MEMORY.md", content: `${home}\nHidden detail` }] : [],
    });
    const recall = (id: string) =>
      memoryTools.recall_memory!(
        {
          ...options,
          bot: { id },
          context: {},
          thread: {},
          state: {},
          secrets: ["Hidden detail"],
          deps: { memory: { read } },
        } as never,
        { args: { query: "residence" } } as never,
      );
    expect(await recall("bot-1")).toMatchObject({
      value: [{ scope: "bot", memory: home }, { memory: "Ordinary" }],
    });
    expect(await recall("bot-2")).toMatchObject({ value: [] });
  });

  it.each(["deny", "require_approval", "unavailable"])(
    "keeps notes local when external save permission is %s",
    async (effect) => {
      const save = vi.fn();
      const { memory, result } = remember(
        { operations: [{ action: "add", content: "Lunch at noon" }] },
        [],
        [],
        {
          memory: { native: true, scope: "isolated", semantic: { indexNotes: true, save } },
          tools: { disabled: new Set(), offered: [{ name: "save_memory" }] },
          trust: {
            loadApprovalRules: async () => {
              if (effect === "unavailable") throw new Error("offline");
              return [{ matchKind: "tool", matchValue: "save_memory", effect }];
            },
          },
        },
      );
      await expect(result).resolves.toMatchObject({ ok: true });
      expect(memory.commit).toHaveBeenCalledOnce();
      expect(save).not.toHaveBeenCalled();
    },
  );

  it("indexes only committed durable changes and keeps the save when indexing fails", async () => {
    const save = vi.fn(async () => {
      throw new Error("offline");
    });
    const options = {
      memory: { native: true, scope: "shared", semantic: { indexNotes: true, save } },
      tools: { disabled: new Set(), offered: [{ name: "save_memory" }] },
    };
    const args = {
      operations: [
        { action: "replace", old_text: "Paris", content: "Berlin" },
        { action: "add", content: "Temporary", until: "2026-04-02" },
        { action: "add", content: "Draft" },
        { action: "remove", old_text: "Draft" },
        { action: "add", content: "Stable" },
      ],
    };
    const docs = [{ path: "MEMORY.md", content: "Paris\nStable\n", revision: 1 }];
    const { memory, result } = remember(args, docs, [], options);
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(memory.commit).toHaveBeenCalledBefore(save);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        content: "Berlin",
        scope: "isolated",
        botId: expect.stringMatching(/^notes-/),
      }),
      expect.anything(),
    );
    save.mockClear();
    for (const overrides of [
      { privateMemberUserId: "member" },
      { tools: { ...options.tools, disabled: new Set(["save_memory"]) } },
      { tools: { ...options.tools, offered: [] } },
      { memory: { ...options.memory, semantic: { save } } },
    ]) {
      await expect(
        remember(args, docs, [], { ...options, ...overrides }).result,
      ).resolves.toMatchObject({ ok: true });
    }
    expect(save).not.toHaveBeenCalled();
  });

  it("rejects recognizable credentials even if the value was never added to the secret store", async () => {
    const content = `-----BEGIN PRIVATE KEY-----\n${"sample".repeat(8)}`;
    const { memory, result } = remember({ operations: [{ action: "add", content }] }, [], []);
    await expect(result).resolves.toHaveProperty("error");
    expect(memory.commit).not.toHaveBeenCalled();
    const save = vi.fn();
    await memoryTools.save_memory!(
      { secrets: [], memory: { semantic: { save } } } as never,
      { args: { content }, finish: (v: unknown) => v } as never,
    );
    expect(save).not.toHaveBeenCalled();
  });

  it("refuses a location in durable memory or an expiry condition", async () => {
    const secrets = locationSecrets("45.500", "-73.000");
    for (const operation of [
      { action: "add", content: "Near 45.5" },
      { action: "add", content: "Going out", until: "Near -73" },
    ]) {
      const { memory, result } = remember({ operations: [operation] }, [], secrets);
      await expect(result).resolves.toEqual({ error: expect.any(String) });
      expect(memory.commit).not.toHaveBeenCalled();
    }
    const save = vi.fn();
    await memoryTools.save_memory!(
      { secrets, memory: { semantic: { save } } } as never,
      { args: { content: "Near 73" }, finish: (v: unknown) => v } as never,
    );
    expect(save).not.toHaveBeenCalled();
  });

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

  it("returns dropped wording escaped as memory is shown", async () => {
    const { result } = remember({ operations: [{ action: "remove", old_text: "Banner" }] }, [
      { path: "MEMORY.md", content: 'Banner "Save <10% & more".\nKeep.\n', revision: 1 },
    ]);
    await expect(result).resolves.toMatchObject({ dropped: ['"Save &lt;10% &amp; more"'] });
  });

  it("offers no dropped wording that holds a hidden value", async () => {
    const secret = '{"key":"cred-7731"}';
    const { result } = remember(
      {
        operations: [
          { action: "remove", old_text: "Token" },
          { action: "remove", old_text: "Subject" },
        ],
      },
      [
        {
          path: "MEMORY.md",
          content: `Token ${secret} for "Northwind".\nSubject "Pay cred-7731 now".\nKeep.\n`,
          revision: 1,
        },
      ],
      [secret, "cred-7731"],
    );
    const { dropped } = (await result) as { dropped: string[] };
    expect(dropped).toEqual(['"Northwind"']);
  });

  it("hides protected values in the entries listed when old_text matches none", async () => {
    const { result } = remember(
      { operations: [{ action: "remove", old_text: "Billing login" }] },
      [
        {
          path: "MEMORY.md",
          content: "Billing token cred-7731 for Northwind.\nKeep.\n",
          revision: 1,
        },
      ],
      ["cred-7731"],
    );
    const { entries } = (await result) as { entries: string[] };
    expect(entries).toEqual(["Billing token [redacted] for Northwind."]);
  });

  it("hides each line of a multi-line protected value in the entries an edit error lists", async () => {
    const secret = '{\n  "client_email": "svc@example.test",\n  "key_id": "k 4471"\n}';
    const { result } = remember(
      { operations: [{ action: "remove", old_text: "client key note" }] },
      [{ path: "MEMORY.md", content: `Credential:\n${secret}\nKeep.\n`, revision: 1 }],
      [secret],
    );
    const { entries } = (await result) as { entries: string[] };
    expect(entries.join("\n")).not.toMatch(/svc@example|4471/);
  });

  it("keeps ordinary wording that matches only a short line of a multi-line value", async () => {
    const { result } = remember(
      { operations: [{ action: "remove", old_text: "chart scale" }] },
      [{ path: "MEMORY.md", content: "Chart uses a log scale.\n", revision: 1 }],
      ["log\nsk-line-2291-abcdef"],
    );
    await expect(result).resolves.toMatchObject({ entries: ["Chart uses a log scale."] });
  });

  it("hides a code memory holds one character per line in the entries a full memory lists", async () => {
    const { result } = remember(
      { operations: [{ action: "add", content: "x".repeat(200_000) }] },
      [{ path: "MEMORY.md", content: "Code:\n4\n8\n1\n9\n2\n7\nKeep.\n", revision: 1 }],
      ["4\n8\n1\n9\n2\n7"],
    );
    const { entries } = (await result) as { entries: string[] };
    expect(entries.join("")).not.toMatch(/\d/);
  });

  it("hides a value an earlier operation in the batch brings onto adjacent lines", async () => {
    const ambiguous = remember(
      {
        operations: [
          { action: "remove", old_text: "Spacer note" },
          { action: "remove", old_text: "word" },
        ],
      },
      [{ path: "MEMORY.md", content: "pass word one\nSpacer note\nword two here\n", revision: 1 }],
      ["pass word one\nword two here"],
    );
    const listed = ((await ambiguous.result) as { entries: string[] }).entries;
    expect(listed.join("\n")).not.toMatch(/one|two/);
  });

  it("lists the line after a hidden value and a copy of one of its lines elsewhere", async () => {
    const full = remember(
      { operations: [{ action: "add", content: "x".repeat(200_000) }] },
      [{ path: "MEMORY.md", content: "Region eu-west\nsk-77\nRegion eu-west\n", revision: 1 }],
      ["Region eu-west\nsk-77\n"],
    );
    await expect(full.result).resolves.toMatchObject({
      entries: ["[redacted]", "[redacted]", "Region eu-west"],
    });
  });

  it("hides a short value saved with its line break in the entries an edit error lists", async () => {
    const { result } = remember(
      { operations: [{ action: "remove", old_text: "login details" }] },
      [{ path: "MEMORY.md", content: "login hunter22\nKeep.\n", revision: 1 }],
      ["hunter22\n"],
    );
    await expect(result).resolves.toMatchObject({ entries: ["login [redacted]"] });
  });

  it("keeps a stored value hidden when an earlier operation in the batch splits it", async () => {
    const { result } = remember(
      {
        operations: [
          { action: "remove", old_text: "alpha bravo" },
          { action: "remove", old_text: "delta" },
        ],
      },
      [{ path: "MEMORY.md", content: "alpha bravo\ncharlie delta\nKeep delta.\n", revision: 1 }],
      ["alpha bravo\ncharlie delta"],
    );
    const { entries } = (await result) as { entries: string[] };
    expect(entries.join("\n")).not.toContain("charlie");
  });

  it("keeps every part of a repeated line hidden when a batch splits the values it holds", async () => {
    const { result } = remember(
      {
        operations: [
          { action: "remove", old_text: "head one" },
          { action: "remove", old_text: "tail two" },
          { action: "remove", old_text: "key gamma" },
        ],
      },
      [
        {
          path: "MEMORY.md",
          content: "head one\nkey-left key-right\nkey-left key-right\ntail two\n",
          revision: 1,
        },
      ],
      ["head one\nkey-left", "key-right\ntail two"],
    );
    const { entries } = (await result) as { entries: string[] };
    expect(entries.join("\n")).not.toMatch(/key-left|key-right/);
  });

  it("lists a copy of an ambiguous entry that is not hidden when another copy is", async () => {
    const { result } = remember(
      { operations: [{ action: "remove", old_text: "Plan" }] },
      [{ path: "MEMORY.md", content: "x-key\nPlan A\nPlan A\nPlan B\n", revision: 1 }],
      ["x-key\nPlan A"],
    );
    await expect(result).resolves.toMatchObject({
      entries: ["[redacted]", "Plan A", "Plan B"],
    });
  });

  it("ranks closest entries by their visible wording, not hidden values", async () => {
    const { result } = remember(
      { operations: [{ action: "remove", old_text: "orchid tulip lily" }] },
      [{ path: "MEMORY.md", content: "Key orchid-tulip-lily\nGarden tulip notes\n", revision: 1 }],
      ["orchid-tulip-lily"],
    );
    await expect(result).resolves.toMatchObject({ entries: ["Garden tulip notes"] });
  });

  it("hides a value ending in a carriage return that memory stores before a line break", async () => {
    const { result } = remember(
      { operations: [{ action: "remove", old_text: "pin details" }] },
      [{ path: "MEMORY.md", content: "pin 55-81-09\r\nKeep.\n", revision: 1 }],
      ["55-81-09\r"],
    );
    await expect(result).resolves.toMatchObject({ entries: ["pin [redacted]"] });
  });

  it("keeps a hidden line's visible wording when a batch changes only another entry", async () => {
    const { result } = remember(
      {
        operations: [
          { action: "remove", old_text: "Unrelated" },
          { action: "remove", old_text: "invoice zebra" },
        ],
      },
      [{ path: "MEMORY.md", content: "Unrelated\ninvoice key tok-5521\n", revision: 1 }],
      ["tok-5521"],
    );
    await expect(result).resolves.toMatchObject({ entries: ["invoice key [redacted]"] });
  });

  it("does not rank an entry for the redaction marker quoted back", async () => {
    const { result } = remember(
      { operations: [{ action: "remove", old_text: "token [redacted]" }] },
      [{ path: "MEMORY.md", content: "Key tok-5521\nRotate the token monthly\n", revision: 1 }],
      ["tok-5521"],
    );
    await expect(result).resolves.toMatchObject({ entries: ["Rotate the token monthly"] });
  });

  it("refuses to edit the archive, which only people see", async () => {
    const { memory, result } = remember(
      { path: "ARCHIVE.md", operations: [{ action: "add", content: "Likes tea" }] },
      [{ path: "ARCHIVE.md", content: "Old entry\n", revision: 1 }],
    );
    await expect(result).resolves.toEqual({ error: ARCHIVE_EDIT_REFUSAL });
    expect(memory.read).not.toHaveBeenCalled();
    expect(memory.commit).not.toHaveBeenCalled();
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

describe("remembering for a private bot outside a private chat", () => {
  const remember = (runUserId: string, options: { role?: string; shared?: boolean } = {}) => {
    const memory = {
      read: vi.fn(async () => ({ documents: [{ path: "MEMORY.md", content: "", revision: 1 }] })),
      commit: vi.fn(async () => ({})),
    };
    const ctx = {
      secrets: [],
      runId: "run-1",
      run: { spaceId: "space-1", userId: runUserId },
      bot: { id: "bot-1", userId: "creator", conversationMode: "private" },
      thread: { id: "group-thread" },
      privateMemberUserId: null,
      context: {},
      deps: {
        memory,
        now: () => new Date("2026-03-05T12:00:00Z"),
        prisma: {
          user: { findUnique: async () => null },
          spaceMember: {
            findUnique: async () => (options.role ? { role: options.role } : null),
          },
        },
      },
    };
    const result = memoryTools.remember!(
      ctx as never,
      {
        args: {
          ...(options.shared ? { shared: true } : {}),
          operations: [{ action: "add", content: "Invoices go to Dana." }],
        },
        finish: (value: unknown) => value,
      } as never,
    );
    return { memory, result };
  };

  it("refuses a group member who may not edit the bot's memory", async () => {
    const { memory, result } = remember("member");
    await expect(result).resolves.toEqual({ error: PRIVATE_BOT_MEMORY_REFUSAL });
    expect(memory.commit).not.toHaveBeenCalled();
  });

  it.each([
    { userId: "creator", role: undefined },
    { userId: "owner", role: "owner" },
  ])("saves to the bot's memory for $userId", async ({ userId, role }) => {
    const { memory, result } = remember(userId, { role });
    await expect(result).resolves.toEqual({ ok: true });
    expect(memory.commit).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "bot", botId: "bot-1" }),
      {},
    );
  });

  it("still lets a member save to the Space's shared memory", async () => {
    const { memory, result } = remember("member", { role: "member", shared: true });
    await expect(result).resolves.toEqual({ ok: true });
    expect(memory.commit).toHaveBeenCalledWith(expect.objectContaining({ scope: "user" }), {});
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
      { action: "add", content: "Works at Combient.", until: "2026-03-19" },
      { action: "replace", old_text: "Paris", content: "Lives in Berlin." },
      { action: "remove", old_text: "Likes tea" },
    ]) {
      expect(issues(operation)).toBeUndefined();
    }
  });

  it("still requires content for add and old_text for replace and remove", () => {
    expect(issues({ action: "add" })).toEqual([
      { path: "operations.0.content", message: "add needs content." },
    ]);
    expect(issues({ action: "replace", content: "x" })).toEqual([
      { path: "operations.0.old_text", message: "replace needs old_text, the entry to change." },
    ]);
    expect(issues({ action: "remove" })).toEqual([
      { path: "operations.0.old_text", message: "remove needs old_text, the entry to change." },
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
});

describe("suggesting a team learning from a private chat", () => {
  const suggest = (
    content: unknown,
    options: {
      privateMemberUserId?: string | null;
      pending?: Array<{ content: string }>;
      secrets?: string[];
    } = {},
  ) => {
    const create = vi.fn(async ({ data }: { data: { content: string } }) => ({
      id: "suggestion-1",
      ...data,
    }));
    const publishSpaceChange = vi.fn(async () => undefined);
    const ctx = {
      runId: "run-1",
      bot: { id: "bot-1" },
      thread: { id: "thread-1" },
      run: { spaceId: "space-1" },
      secrets: options.secrets ?? [],
      privateMemberUserId:
        options.privateMemberUserId === undefined ? "member-1" : options.privateMemberUserId,
      deps: {
        prisma: {
          $transaction: async (work: (tx: unknown) => unknown) =>
            work({
              $queryRaw: vi.fn(async () => []),
              memorySuggestion: { findMany: vi.fn(async () => options.pending ?? []), create },
            }),
        },
        events: { publishSpaceChange },
      },
    };
    const result = memoryTools.suggest_team_learning!(
      ctx as never,
      { args: { content }, finish: (value: unknown) => value } as never,
    );
    return { create, publishSpaceChange, result };
  };

  it("records a pending suggestion from the chat's member and its run", async () => {
    const { create, publishSpaceChange, result } = suggest("  Deploys go out on Tuesdays. ");
    expect(await result).toEqual({ ok: true, note: expect.stringContaining("Tell the member") });
    expect(create).toHaveBeenCalledWith({
      data: {
        spaceId: "space-1",
        botId: "bot-1",
        proposerUserId: "member-1",
        content: "Deploys go out on Tuesdays.",
        sourceRunId: "run-1",
        sourceThreadId: "thread-1",
        status: "pending",
      },
      select: expect.any(Object),
    });
    expect(publishSpaceChange).toHaveBeenCalledWith("space-1", "memory");
  });

  it("refuses a draft carrying a protected value, before any reviewer sees it", async () => {
    const { create, result } = suggest("The staging token is sk-fixture-secret-123.", {
      secrets: ["sk-fixture-secret-123"],
    });
    expect(await result).toEqual({ error: expect.stringContaining("cannot contain credentials") });
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses outside a private chat, where remember already reaches the team", async () => {
    const { create, result } = suggest("Deploys go out on Tuesdays.", {
      privateMemberUserId: null,
    });
    expect(await result).toEqual({ error: expect.stringContaining("only for private chats") });
    expect(create).not.toHaveBeenCalled();
  });

  it("does not record the same pending learning twice", async () => {
    const { create, result } = suggest("Deploys go out on Tuesdays.", {
      pending: [{ content: "Deploys go out on Tuesdays." }],
    });
    expect(await result).toEqual({ ok: true, note: expect.stringContaining("already waiting") });
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses once the member has many suggestions waiting", async () => {
    const { create, result } = suggest("Deploys go out on Tuesdays.", {
      pending: Array.from({ length: 10 }, (_, index) => ({ content: `Fact ${index}.` })),
    });
    expect(await result).toEqual({ error: expect.stringContaining("waiting for review") });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([[""], ["   "], [42], ["x".repeat(1_001)]])("refuses content %#", async (content) => {
    const { create, result } = suggest(content);
    expect(await result).toEqual({ error: expect.any(String) });
    expect(create).not.toHaveBeenCalled();
  });
});

describe("shared memory from a private chat", () => {
  const remember = (role: "owner" | "member") => {
    const commit = vi.fn();
    const ctx = {
      runId: "run-1",
      bot: { id: "bot-1" },
      thread: { id: "thread-1" },
      run: { spaceId: "space-1", userId: "member-1" },
      context: {},
      privateMemberUserId: "member-1",
      deps: {
        prisma: {
          user: { findUnique: vi.fn(async () => null) },
          spaceMember: { findUnique: vi.fn(async () => ({ role })) },
        },
        memory: { read: vi.fn(async () => ({ documents: [] })), commit },
      },
    };
    const result = memoryTools.remember!(
      ctx as never,
      {
        args: { shared: true, operations: [{ action: "add", content: "Team fact." }] },
        finish: (value: unknown) => value,
      } as never,
    );
    return { commit, result };
  };

  it("points a member who is not an owner to a suggestion instead of writing", async () => {
    const { commit, result } = remember("member");
    expect(await result).toEqual({ error: expect.stringContaining("suggest_team_learning") });
    expect(commit).not.toHaveBeenCalled();
  });
});

describe("semantic memory answers", () => {
  const secret = "cred-7731";
  const context = (semantic: Record<string, unknown>, secrets = [secret]) => ({
    secrets,
    bot: { id: "bot-1" },
    thread: { id: "thread-1", historyCompactedUpToSeq: null },
    context: {},
    state: {},
    memory: { semantic, scope: "isolated" },
  });

  it("hides protected values in recalled memories", async () => {
    const recall = vi.fn(async () => ({
      ok: true,
      value: [{ memory: `Billing token ${secret} for Northwind.`, score: 1 }],
    }));
    const result = await memoryTools.recall_memory!(
      context({ recall }) as never,
      { args: { query: "billing" } } as never,
    );
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result).toMatchObject({
      value: [{ memory: "Billing token [redacted] for Northwind." }],
    });
  });

  it("hides a protected value that straddles the recalled-memory length limit", async () => {
    const memory = `${"x".repeat(MAX_RECALLED_MEMORY_CHARS - 4)}${secret} tail`;
    const recall = vi.fn(async () => ({ ok: true, value: [{ memory, score: 1 }] }));
    const result = await memoryTools.recall_memory!(
      context({ recall }) as never,
      { args: { query: "billing" } } as never,
    );
    const shown = (result as { value: Array<{ memory: string }> }).value[0]!.memory;
    expect(shown).toHaveLength(MAX_RECALLED_MEMORY_CHARS);
    expect(shown.endsWith("x[red")).toBe(true);
  });

  it("hides protected values in a reflected answer", async () => {
    const reflect = vi.fn(async () => ({ ok: true, value: `The token is ${secret}.` }));
    const result = await memoryTools.reflect_memory!(
      context({ reflect }) as never,
      { args: { query: "billing" } } as never,
    );
    expect(result).toEqual({ ok: true, value: "The token is [redacted]." });
  });

  it("hides a protected value at the edge of a reflected answer", async () => {
    const reflect = vi.fn(async () => ({ ok: true, value: "The token is\ntok-88\n" }));
    const result = await memoryTools.reflect_memory!(
      context({ reflect }, ["\ntok-88\n"]) as never,
      { args: { query: "billing" } } as never,
    );
    expect(result).toEqual({ ok: true, value: "The token is[redacted]" });
  });
});
