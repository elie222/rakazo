import type { PageDetail } from "@rakazo/contracts";
import { PAGE_PRIVATE_ERROR_CODE } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";

vi.mock("../api/api", () => ({ rpc: vi.fn() }));
const sessionCaches: Array<() => void> = [];
vi.mock("../api/session", () => ({
  registerSessionDiskCache: (clear: () => void) => sessionCaches.push(clear),
}));

vi.mock("./page-runtime", () => ({ loadPageRuntime: async () => "" }));
vi.mock("../i18n/i18n", () => ({ getActiveUiLocale: () => "en" }));

const {
  chatOnScreen,
  pageCardState,
  pageDocument,
  pageMessage,
  pageReadFailure,
  pagePreviewLayout,
  refreshPagesFromSignal,
} = await import("./pages");
const { rpc } = await import("../api/api");

const detail = (overrides: Partial<PageDetail> = {}): PageDetail => ({
  id: "page-1",
  title: "Duplex voice build",
  botId: "bot-1",
  groupId: null,
  visibility: "private",
  currentVersion: 2,
  pinned: false,
  icon: null,
  iconColor: null,
  createdAt: "2026-10-30T10:00:00.000Z",
  updatedAt: "2026-10-30T11:00:00.000Z",
  version: 2,
  code: "exports.default = () => null;",
  images: {},
  abilities: [],
  owner: { name: "RJ", image: null },
  shareUrl: null,
  ...overrides,
});

describe("pagePreviewLayout", () => {
  it("shows the page's top at 1200:630, laid out 1/0.6 wider and scaled back to the card", () => {
    expect(pagePreviewLayout(390)).toEqual({
      height: 204.75,
      frameWidth: 650,
      frameHeight: 341.25,
      scale: 0.6,
    });
    const ipad = pagePreviewLayout(638);
    expect(ipad.frameWidth * ipad.scale).toBeCloseTo(638);
    expect(ipad.frameHeight * ipad.scale).toBeCloseTo(ipad.height);
  });
});

describe("pageCardState", () => {
  it("names the page by its current title and tells deleted, private and failed apart", () => {
    expect(pageReadFailure({ code: "NOT_FOUND" })).toBe("deleted");
    expect(pageReadFailure({ code: PAGE_PRIVATE_ERROR_CODE })).toBe("private");
    expect(pageReadFailure({ code: "FORBIDDEN" })).toBe("failed");
    expect(pageReadFailure(new Error("offline"))).toBe("failed");
    expect(pageCardState({ version: 1, title: "Gone" }, "deleted")).toEqual({
      status: "deleted",
      title: "Gone",
    });
    expect(pageCardState({ version: 1, title: "Private" }, "private")).toEqual({
      status: "private",
      title: "Private",
    });
    expect(pageCardState({ version: 1, title: "Old title" }, null)).toEqual({
      status: "loading",
      title: "Old title",
    });
    expect(pageCardState({ version: 1, title: "Old title" }, "failed")).toEqual({
      status: "failed",
      title: "Old title",
    });
    // A newer version alone does not make a card older: only a later card in the chat does.
    expect(pageCardState({ version: 1, title: "Old title" }, detail())).toEqual({
      status: "ready",
      title: "Duplex voice build",
      detail: detail(),
    });
  });
});

describe("pageMessage", () => {
  it("reads a WebView message, and nothing from text that is not one", () => {
    const link = { type: "rakazo-page:open-link", url: "https://example.com/" };
    expect(pageMessage(JSON.stringify(link))).toEqual(link);
    expect(pageMessage("not json")).toBeNull();
  });
});

describe("getLatestPage", () => {
  it("shares one refresh across cards newer than the cached page, and forgets pages on a session change", async () => {
    const { rpc } = await import("../api/api");
    const read = vi.mocked(rpc);
    const { getLatestPage } = await import("./pages");
    const at = (currentVersion: number) => ({ id: "p1", currentVersion }) as PageDetail;
    read.mockResolvedValueOnce(at(1) as never);
    expect((await getLatestPage("p1")).currentVersion).toBe(1);
    // A card for version 1 uses the cache; one for version 2 must not show version 1.
    expect((await getLatestPage("p1", { atLeastVersion: 1 })).currentVersion).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue(at(2) as never);
    const cards = await Promise.all([
      getLatestPage("p1", { atLeastVersion: 2 }),
      getLatestPage("p1", { atLeastVersion: 2 }),
    ]);
    expect(cards.map((page) => page.currentVersion)).toEqual([2, 2]);
    expect(read).toHaveBeenCalledTimes(2);

    for (const clear of sessionCaches) clear();
    read.mockResolvedValueOnce(at(2) as never);
    await getLatestPage("p1");
    expect(read).toHaveBeenCalledTimes(3);

    const woken = vi.fn();
    const unsubscribe = chatOnScreen.subscribe(woken);
    try {
      refreshPagesFromSignal();
      expect(woken).toHaveBeenCalledOnce();
      read.mockResolvedValueOnce(at(3) as never);
      expect((await getLatestPage("p1")).currentVersion).toBe(3);
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      unsubscribe();
    }
  });
});

describe("removePage", () => {
  it("treats a page deleted on another device first as deleted, not as a failure", async () => {
    const { rpc } = await import("../api/api");
    const { removePage } = await import("./pages");
    vi.mocked(rpc).mockRejectedValueOnce({ code: "NOT_FOUND" } as never);
    await expect(removePage("p1")).resolves.toEqual({ ok: true });
    vi.mocked(rpc).mockRejectedValueOnce(new Error("offline") as never);
    await expect(removePage("p1")).rejects.toThrow("offline");
  });
});

describe("pageDocument", () => {
  it("reads each picture once and leaves out one that cannot be read", async () => {
    vi.mocked(rpc).mockImplementation((async (_proc: string, input: { imageId: string }) => {
      if (input.imageId === "i2") throw new Error("gone");
      return { src: "data:image/webp;base64,AAAA" };
    }) as never);
    const page = {
      pageId: "page-1",
      version: 2,
      code: "",
      images: { hotel: "i1", logo: "i2" },
    };
    const html = await pageDocument("https://api.example.test", page, "light", "Error");
    expect(html).toContain('"images":{"hotel":"data:image/webp;base64,AAAA"}');
    await pageDocument("https://api.example.test", page, "light", "Error");
    const reads = vi
      .mocked(rpc)
      .mock.calls.map(([, input]) => (input as { imageId: string }).imageId);
    expect(reads.filter((id) => id === "i1")).toHaveLength(1);
    expect(reads.filter((id) => id === "i2")).toHaveLength(2);
  });
});
