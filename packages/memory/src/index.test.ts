import type { AdapterContext } from "@rakazo/adapter-kit";
import { MemoryDocumentLimitError, MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { MarkdownMemoryStore } from "./index.js";

const context: AdapterContext = {
  operationId: "read-memory",
  traceId: "read-memory",
  spaceId: "workspace-1",
  userId: "user-1",
  signal: new AbortController().signal,
};

describe("memory store contract shape", () => {
  it("reads the most recently updated documents first", async () => {
    const updatedAt = new Date("2026-08-16T10:00:00.000Z");
    const findMany = vi
      .fn()
      .mockResolvedValue([
        { id: "memory-1", path: "facts.md", content: "A fact", revision: 3, updatedAt },
      ]);
    const store = new MarkdownMemoryStore({ memoryDocument: { findMany } } as never);

    await expect(store.read({ scope: "bot", botId: "bot-1" }, context)).resolves.toEqual({
      documents: [
        {
          id: "memory-1",
          path: "facts.md",
          content: "A fact",
          revision: 3,
          updatedAt: updatedAt.toISOString(),
        },
      ],
    });
    expect(findMany).toHaveBeenCalledWith({
      where: {
        spaceId: "workspace-1",
        scope: "bot",
        botId: "bot-1",
      },
      orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
    });
  });

  it("removes one document by scope, bot and path inside the caller's space", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const store = new MarkdownMemoryStore({ memoryDocument: { deleteMany } } as never);
    await expect(
      store.remove(
        { id: "memory-9", scope: "bot", botId: "bot-1", path: "projects/retired.md" },
        context,
      ),
    ).resolves.toEqual({ removed: true });
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        id: "memory-9",
        spaceId: "workspace-1",
        scope: "bot",
        botId: "bot-1",
        path: "projects/retired.md",
      },
    });
  });

  it("returns false for a missing user document without touching bot memory", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 0 });
    const store = new MarkdownMemoryStore({ memoryDocument: { deleteMany } } as never);
    await expect(
      store.remove({ id: "missing", scope: "user", path: "projects/retired.md" }, context),
    ).resolves.toEqual({ removed: false });
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        id: "missing",
        spaceId: "workspace-1",
        scope: "user",
        botId: null,
        path: "projects/retired.md",
      },
    });
  });
});

describe("saving over a newer revision", () => {
  const store = (revision: number) => {
    const tx = { memoryDocument: { findFirst: vi.fn().mockResolvedValue({ id: "m", revision }) } };
    return new MarkdownMemoryStore({
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    } as never);
  };

  it("refuses with a revision conflict the caller can recognise", async () => {
    await expect(
      store(3).commit(
        { scope: "user", path: "facts.md", content: "new", expectedRevision: 2 },
        context,
      ),
    ).rejects.toBeInstanceOf(MemoryRevisionConflictError);
  });

  it("refuses creating a new document once maxDocuments is reached", async () => {
    const create = vi.fn();
    const tx = {
      memoryDocument: {
        findFirst: vi.fn().mockResolvedValue(null),
        count: vi.fn().mockResolvedValue(16),
        create,
      },
    };
    const limited = new MarkdownMemoryStore({
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    } as never);
    await expect(
      limited.commit(
        { scope: "user", path: "projects/alpha.md", content: "# Alpha", maxDocuments: 16 },
        context,
      ),
    ).rejects.toBeInstanceOf(MemoryDocumentLimitError);
    expect(create).not.toHaveBeenCalled();
  });

  it("allows editing an existing document even when maxDocuments is reached", async () => {
    const count = vi.fn();
    const tx = {
      memoryDocument: {
        findFirst: vi.fn().mockResolvedValue({ id: "m", revision: 1 }),
        count,
        update: vi.fn().mockResolvedValue({
          id: "m",
          path: "projects/alpha.md",
          revision: 2,
          content: "updated",
        }),
      },
      memoryRevision: { create: vi.fn().mockResolvedValue({}) },
    };
    const limited = new MarkdownMemoryStore({
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    } as never);
    await expect(
      limited.commit(
        {
          scope: "user",
          path: "projects/alpha.md",
          content: "updated",
          expectedRevision: 1,
          maxDocuments: 16,
        },
        context,
      ),
    ).resolves.toMatchObject({ revision: 2 });
    expect(count).not.toHaveBeenCalled();
  });
});
