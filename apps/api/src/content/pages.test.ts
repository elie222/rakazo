import { PAGE_PRIVATE_ERROR_CODE } from "@rakazo/contracts";
import { IsolationError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  getPage,
  listPages,
  PageListCursorError,
  PagePrivateError,
  removePage,
  setPageVisibility,
} from "./pages.js";

type Row = { id: string; title: string; visibility: string; shareSecretId: string | null };

/** An in-memory page and its secrets, with transactions that roll back on a throw. */
function fakeDeps(hooks: { onUpdate?: (attempt: number) => void } = {}) {
  let page: Row | null = {
    id: "page-1",
    title: "Plan",
    visibility: "private",
    shareSecretId: null,
  };
  let secrets = new Map<string, { id: string; ciphertext: string }>();
  const tokens = new Map<string, string>();
  let sealed = 0;
  let updates = 0;
  // A write another request committed; a rollback of this one never undoes it.
  let committedElsewhere: (() => void) | undefined;
  const summary = (row: Row) => ({
    ...row,
    botId: "bot-1",
    groupId: null,
    currentVersion: 1,
    sidebarPins: [],
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
  const install = (id: string, ciphertext: string) => {
    secrets.set(id, { id, ciphertext });
    page = { ...page!, visibility: "link", shareSecretId: id };
  };
  const tx = {
    page: {
      findFirst: async () => null,
      findUnique: async () =>
        page ? { shareSecretId: page.shareSecretId, spaceAccess: null } : null,
      updateMany: async ({ where, data }: { where: Row; data: Partial<Row> }) => {
        hooks.onUpdate?.(updates++);
        if (!page || page.shareSecretId !== where.shareSecretId) return { count: 0 };
        page = { ...page, ...data };
        return { count: 1 };
      },
      delete: async () => {
        const deleted = page!;
        page = null;
        return { shareSecretId: deleted.shareSecretId };
      },
    },
    pageImage: { findMany: async () => [] },
    pageVersion: { findUnique: async () => ({ source: "" }) },
    secret: {
      create: async ({ data }: { data: { id: string; ciphertext: string } }) => {
        secrets.set(data.id, { id: data.id, ciphertext: data.ciphertext });
      },
      findUnique: async ({ where }: { where: { id: string } }) => secrets.get(where.id) ?? null,
      deleteMany: async ({ where }: { where: { id: string } }) => {
        secrets.delete(where.id);
      },
    },
  };
  const prisma = {
    page: { findFirst: async () => (page ? summary(page) : null) },
    pageVersion: { findUnique: async () => ({ source: "", code: "compiled", abilities: [] }) },
    spaceMember: { count: async () => 0 },
    user: { findUnique: async () => ({ name: "Owner", image: null }) },
    pageReaderState: { findUnique: async () => null },
    secret: tx.secret,
    $transaction: async (work: (client: typeof tx) => Promise<unknown>) => {
      const saved = { page, secrets: new Map(secrets) };
      try {
        return await work(tx);
      } catch (error) {
        page = saved.page;
        secrets = saved.secrets;
        committedElsewhere?.();
        throw error;
      }
    },
  };
  const store = {
    put: vi.fn(async (token: string) => {
      sealed++;
      const record = { id: `secret-${sealed}`, ciphertext: `ref-${sealed}` };
      tokens.set(record.ciphertext, token);
      return record;
    }),
    load: vi.fn(async (ref: string) => tokens.get(ref)!),
    delete: vi.fn(async (ref: string) => {
      tokens.delete(ref);
    }),
  };
  const artifacts = { remove: vi.fn() };
  const deps = { prisma, secrets: store, artifacts, webOrigin: "https://rakazo.test" } as never;
  return {
    deps,
    store,
    install: (token: string) => {
      tokens.set("ref-winner", token);
      committedElsewhere = () => install("secret-winner", "ref-winner");
      committedElsewhere();
    },
    page: () => page,
    secretIds: () => [...secrets.keys()],
  };
}

const actor = { userId: "user-1", spaceId: "space-1" } as never;
const signal = new AbortController().signal;
const share = (deps: unknown, visibility: "link" | "private") =>
  setPageVisibility(deps as never, actor, { pageId: "page-1", visibility }, signal);

describe("page links", () => {
  it("gives a later or racing turn-on the link the page already has", async () => {
    const fake = fakeDeps();
    const first = await share(fake.deps, "link");
    const second = await share(fake.deps, "link");
    expect(second.shareUrl).toBe(first.shareUrl);
    expect(fake.store.put).toHaveBeenCalledTimes(1);
    expect(fake.secretIds()).toEqual(["secret-1"]);

    // Another turn-on lands after this one read the page and before its swap.
    const raced = fakeDeps({
      onUpdate: (attempt) => {
        if (attempt === 0) raced.install("WinnerToken");
      },
    });
    const result = await share(raced.deps, "link");
    expect(result.shareUrl).toContain("WinnerToken");
    expect(raced.page()?.shareSecretId).toBe("secret-winner");
    expect(raced.secretIds()).toEqual(["secret-winner"]);
    // The token this call sealed, which no page uses, leaves the secret store too.
    expect(raced.store.delete).toHaveBeenCalledWith(
      "ref-1",
      expect.objectContaining({ recordId: "secret-1" }),
    );
    expect(raced.store.delete).not.toHaveBeenCalledWith("ref-winner", expect.anything());
  });

  it("removes a turned-off or deleted page's token from the secret store", async () => {
    const fake = fakeDeps();
    await share(fake.deps, "link");
    await share(fake.deps, "private");
    expect(fake.store.delete).toHaveBeenCalledWith(
      "ref-1",
      expect.objectContaining({ recordId: "secret-1" }),
    );
    await share(fake.deps, "link");
    await removePage(fake.deps, actor, "page-1");
    expect(fake.store.delete).toHaveBeenCalledWith(
      "ref-2",
      expect.objectContaining({ recordId: "secret-2" }),
    );
    expect(fake.secretIds()).toEqual([]);
  });

  it("keeps the page working when the store cannot drop a retired token", async () => {
    const fake = fakeDeps();
    fake.store.delete.mockRejectedValue(new Error("provider down"));
    await share(fake.deps, "link");
    await expect(share(fake.deps, "private")).resolves.toEqual({
      visibility: "private",
      shareUrl: null,
    });
    expect(fake.page()?.shareSecretId).toBeNull();
  });

  it("issues a new link when the page's link token cannot be read", async () => {
    const fake = fakeDeps();
    await share(fake.deps, "link");
    fake.store.load.mockRejectedValueOnce(new Error("provider down"));
    fake.store.delete.mockRejectedValueOnce(new Error("provider down"));
    const result = await share(fake.deps, "link");
    expect(result.shareUrl).toMatch(/^https:\/\/rakazo\.test\//);
    expect(fake.page()).toMatchObject({ visibility: "link", shareSecretId: "secret-2" });
    expect(fake.secretIds()).toEqual(["secret-2"]);
    expect(fake.store.delete).toHaveBeenCalledWith(
      "ref-1",
      expect.objectContaining({ recordId: "secret-1" }),
    );
    // The new link reads back on the next turn-on.
    await expect(share(fake.deps, "link")).resolves.toEqual(result);
  });

  it("reads a shared page's link from the secret store only when asked for it", async () => {
    const fake = fakeDeps();
    const { shareUrl } = await share(fake.deps, "link");
    fake.store.load.mockClear();
    const card = await getPage(fake.deps, actor, { pageId: "page-1" });
    expect(card).toMatchObject({
      visibility: "link",
      shareUrl: null,
      viewerSpaceId: "space-1",
    });
    expect(fake.store.load).not.toHaveBeenCalled();
    const opened = await getPage(fake.deps, actor, { pageId: "page-1", link: true });
    expect(opened.shareUrl).toBe(shareUrl);
    expect(fake.store.load).toHaveBeenCalledTimes(1);
  });

  it("gives a private page an authenticated print URL on the web origin", async () => {
    const fake = fakeDeps();
    const detail = await getPage(fake.deps, actor, { pageId: "page-1", link: true });
    expect(detail).toMatchObject({
      shareUrl: null,
      printUrl: "https://rakazo.test/page/page-1/print?space=space-1",
    });
  });

  it("gives a private page an installable app URL in its Space", async () => {
    const fake = fakeDeps();
    const detail = await getPage(fake.deps, actor, { pageId: "page-1", link: true });
    expect(detail.appUrl).toBe("https://rakazo.test/page/page-1?space=space-1");
  });

  it("opens a shared page for its owner when its link token cannot be read", async () => {
    const fake = fakeDeps();
    await share(fake.deps, "link");
    fake.store.load.mockRejectedValue(new Error("provider down"));
    const detail = await getPage(fake.deps, actor, { pageId: "page-1", link: true });
    expect(detail).toMatchObject({ code: "compiled", visibility: "link", shareUrl: null });
  });
});

function fakeList() {
  const pins = vi.fn().mockResolvedValue([]);
  const pages = vi.fn().mockResolvedValue([]);
  return { prisma: { page: { findMany: pages }, sidebarPin: { findMany: pins } } as never, pins };
}

describe("page title search", () => {
  it.each([
    ["release_", "release\\_"],
    ["10%", "10\\%"],
    ["folder\\draft", "folder\\\\draft"],
    ["Release notes", "Release notes"],
  ])("treats %s as literal text", async (query, contains) => {
    const { prisma, pins } = fakeList();
    await listPages(prisma, actor, { query });
    expect(pins.mock.calls[0]?.[0].where.page).toEqual({
      spaceId: "space-1",
      userId: "user-1",
      title: { contains, mode: "insensitive" },
    });
  });

  it("omits the title filter for an empty query", async () => {
    const { prisma, pins } = fakeList();
    await listPages(prisma, actor, { query: "" });
    expect(pins.mock.calls[0]?.[0].where.page).toEqual({
      spaceId: "space-1",
      userId: "user-1",
    });
  });

  it("returns an empty page without querying when the title query contains a NUL byte", async () => {
    const { prisma, pins } = fakeList();
    await expect(listPages(prisma, actor, { query: "plan\u0000v2" })).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    expect(pins).not.toHaveBeenCalled();
  });

  it("rejects a list cursor whose id contains a NUL byte", async () => {
    const { prisma, pins } = fakeList();
    const cursor = Buffer.from(
      JSON.stringify({ updatedAt: new Date(0).toISOString(), id: "page\u00001" }),
    ).toString("base64url");
    await expect(
      listPages(prisma, actor, { cursor, query: "plan\u0000v2" }),
    ).rejects.toBeInstanceOf(PageListCursorError);
    expect(pins).not.toHaveBeenCalled();
  });
});

describe("shared Space page reads", () => {
  type SharedRow = {
    id: string;
    title: string;
    groupId: string | null;
    visibility: string;
    spaceAccess: string | null;
    spaceFirstVersion: number | null;
    currentVersion: number;
    icon: string | null;
    iconColor: string | null;
    createdAt: Date;
    updatedAt: Date;
    userId: string;
    spaceId: string;
    memberUserId: string | null;
    bot: {
      userId: string;
      access: string;
      conversationMode: string;
      members: { userId: string }[];
    } | null;
    space: { memberships: { userId: string; role: string }[] };
    grants: { id: string; firstVersion: number; access: string }[];
  };

  function sharedDeps(
    row: SharedRow | null,
    options: { ownerActive?: boolean; readerState?: Record<string, unknown> } = {},
  ) {
    const tx = {
      page: { findFirst: vi.fn(async () => row) },
      spaceMember: {
        findUnique: vi.fn(async () => (options.ownerActive === false ? null : { id: "m-owner" })),
      },
      user: {
        findUnique: vi.fn(async () => ({ name: "Owner", image: null })),
      },
      pageVersion: {
        findUnique: vi.fn(
          async ({ where }: { where: { pageId_version: { version: number } } }) => ({
            id: `v-${where.pageId_version.version}`,
            title: `Plan v${where.pageId_version.version}`,
            code: "compiled",
            images: {},
            abilities: ["ask"],
          }),
        ),
      },
      pageReaderState: {
        findUnique: vi.fn(async () =>
          options.readerState
            ? { id: "state-1", values: Object.entries(options.readerState) }
            : null,
        ),
      },
    };
    const prisma = {
      page: { findFirst: vi.fn(async () => null) },
      $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
    };
    return {
      deps: { prisma, secrets: {}, artifacts: {}, webOrigin: "https://rakazo.test" } as never,
      tx,
    };
  }

  const baseRow = (overrides: Partial<SharedRow> = {}): SharedRow => ({
    id: "page-1",
    title: "Plan",
    groupId: null,
    visibility: "people",
    spaceAccess: "view",
    spaceFirstVersion: 1,
    currentVersion: 2,
    icon: null,
    iconColor: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    userId: "owner-1",
    spaceId: "space-1",
    memberUserId: null,
    bot: { userId: "owner-1", access: "space", conversationMode: "shared", members: [] },
    space: { memberships: [{ userId: "user-1", role: "member" }] },
    grants: [],
    ...overrides,
  });

  it("shapes a Space-shared page without owner-only fields and skips owner lookup on refusal", async () => {
    const shared = sharedDeps(baseRow(), { readerState: { tab: "summary" } });
    const detail = await getPage(shared.deps, actor, { pageId: "page-1" });
    expect(detail).toMatchObject({
      id: "page-1",
      title: "Plan",
      isOwner: false,
      botId: null,
      groupId: null,
      pinned: false,
      chatPinned: false,
      spaceWide: true,
      visibility: "people",
      owner: { name: "Owner", image: null },
      shareUrl: null,
      viewerSpaceId: "space-1",
      readerState: { tab: "summary" },
    });

    const unshared = sharedDeps(
      baseRow({ visibility: "private", spaceAccess: null, spaceFirstVersion: null }),
    );
    await expect(getPage(unshared.deps, actor, { pageId: "page-1" })).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: PAGE_PRIVATE_ERROR_CODE,
    });
    expect(unshared.tx.user.findUnique).not.toHaveBeenCalled();

    const groupUnshared = sharedDeps(
      baseRow({
        visibility: "private",
        spaceAccess: null,
        spaceFirstVersion: null,
        bot: null,
        groupId: "group-1",
      }),
    );
    await expect(getPage(groupUnshared.deps, actor, { pageId: "page-1" })).rejects.toBeInstanceOf(
      PagePrivateError,
    );
  });
});
