import type {
  AdapterContext,
  ArtifactStore,
  ComputerRef,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";
import {
  attachWorkspaceFileToThread,
  createEarlierFileQueue,
  listCurrentTurnFiles,
  listRecentThreadFiles,
  materializeCurrentTurnFiles,
  materializeEarlierFiles,
  materializeRecentThreadFiles,
  turnMediaLoader,
} from "./thread-artifacts.js";
import {
  currentTurnFilesInstruction,
  pdfTextInstruction,
  recentThreadFilesInstruction,
} from "./thread-artifacts.prompt.js";

it("offers PDF extraction only for the bot shell and the supplied PDF paths", () => {
  const pdf = {
    name: "untrusted $(example).pdf",
    mimeType: "application/pdf",
    path: "attachments/a.pdf",
    size: 100,
  };
  const text = { ...pdf, mimeType: "text/plain", path: "attachments/b.txt" };
  const second = { ...pdf, path: "attachments/c.pdf" };
  const shell = [{ name: "shell" }];
  expect(pdfTextInstruction([pdf], [{ name: "user_computer_shell" }])).toBe("");
  expect(pdfTextInstruction([text], shell)).toBe("");
  expect(pdfTextInstruction([pdf], shell, pdf.size - 1)).toBe("");
  const hints = pdfTextInstruction([pdf, text, second], shell);
  expect(hints).not.toContain(pdf.name);
  expect(hints).not.toContain(text.path);
  for (const file of [pdf, second]) expect(hints).toContain(`'${file.path}' -`);
});

describe("current-turn thread files", () => {
  it("reads only matching originals in this space, bounded by the stored size and the turn limit", async () => {
    const audio = {
      kind: "file",
      name: "note.mp3",
      artifactId: "a",
      mimeType: "audio/mpeg",
      size: 1,
    } as const;
    const video = { ...audio, name: "clip.mp4", artifactId: "b", mimeType: "video/mp4" };
    const findMany = vi.fn().mockResolvedValue([
      { id: "a", userId: "user", storageKey: "original", size: 3, mimeType: audio.mimeType },
      { id: "b", userId: "user", storageKey: "clip", size: 2, mimeType: video.mimeType },
    ]);
    const data = new Uint8Array([1, 2, 3]);
    const getBounded = vi.fn().mockResolvedValue(data);
    const context = {
      spaceId: "space",
      userId: "user",
      operationId: "op",
      traceId: "trace",
      signal: new AbortController().signal,
    };
    const load = turnMediaLoader(
      {
        prisma: { artifact: { findMany } } as unknown as PrismaClient,
        artifacts: { getBounded } as unknown as ArtifactStore,
        maxUploadSizeBytes: 4,
      },
      [audio, video],
      context,
    );
    expect(findMany).not.toHaveBeenCalled();
    expect(await load?.([audio.mimeType])).toEqual([{ mimeType: audio.mimeType, data }]);
    expect(findMany).toHaveBeenCalledWith({ where: { spaceId: "space", id: { in: ["a"] } } });
    expect(getBounded).toHaveBeenCalledWith("original", context, 3);
    expect(await load?.([audio.mimeType, video.mimeType])).toEqual([]);
    expect(getBounded).not.toHaveBeenCalledWith("clip", context, expect.anything());
    findMany.mockResolvedValue([
      { id: "a", userId: "user", storageKey: "wrong", size: 3, mimeType: "text/plain" },
    ]);
    getBounded.mockResolvedValueOnce(data.subarray(0, 1));
    findMany.mockResolvedValueOnce([
      { id: "a", userId: "user", storageKey: "truncated", size: 3, mimeType: audio.mimeType },
    ]);
    expect(await load?.([audio.mimeType])).toEqual([]);
    getBounded.mockClear();
    findMany.mockResolvedValueOnce([
      { id: "a", userId: "other", storageKey: "private", size: 3, mimeType: audio.mimeType },
    ]);
    expect(await load?.([audio.mimeType])).toEqual([]);
    expect(await load?.([audio.mimeType])).toEqual([]);
    expect(getBounded).not.toHaveBeenCalled();
  });

  it.each([
    ["reports\\draft.pdf", undefined, "draft.pdf"],
    ["reports/nested\\draft.pdf", undefined, "draft.pdf"],
    ["reports\\nested/draft.pdf", undefined, "draft.pdf"],
    ["reports/draft.pdf", undefined, "draft.pdf"],
    ["draft.pdf", undefined, "draft.pdf"],
    ["reports\\draft.pdf", "  ", "draft.pdf"],
    ["reports\\draft.pdf", "  Custom report.pdf  ", "Custom report.pdf"],
  ])("names attachment %s with override %s as %s", async (filePath, name, expectedName) => {
    const artifact = {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(async ({ data }) => ({ id: "artifact", ...data })),
    };
    const tx = { artifact, $queryRaw: vi.fn().mockResolvedValue([]) };
    const put = vi.fn().mockResolvedValue({ id: "stored" });
    const result = await attachWorkspaceFileToThread(
      {
        prisma: {
          run: { findUnique: vi.fn(async () => null) },
          artifact,
          $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
        } as unknown as PrismaClient,
        artifacts: { put } as unknown as ArtifactStore,
      },
      {
        spaceId: "space",
        userId: "owner",
        botId: "bot",
        runId: "run",
        filePath,
        name,
        bytes: new Uint8Array([1, 2, 3]),
        operationId: "op",
      },
    );
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({ name: expectedName, mimeType: "application/pdf" }),
      expect.anything(),
    );
    const versionLookup = tx.$queryRaw.mock.calls
      .map(([sql]) => sql as TemplateStringsArray | { strings: string[]; values: unknown[] })
      .find(
        (sql): sql is { strings: string[]; values: unknown[] } =>
          "strings" in sql && sql.strings.join(" ").includes('lower("name") = lower('),
      );
    expect(versionLookup?.values).toContain(expectedName);
    expect(artifact.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: expectedName }) }),
    );
    expect(result.block).toMatchObject({ name: expectedName, mimeType: "application/pdf" });
  });
  it("signals the Space's artifacts after a file is attached", async () => {
    const artifact = {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(async ({ data }) => ({ id: "artifact", ...data })),
    };
    const tx = { artifact, $queryRaw: vi.fn().mockResolvedValue([]) };
    const publishSpaceChange = vi.fn(async () => {});
    await attachWorkspaceFileToThread(
      {
        prisma: {
          run: { findUnique: vi.fn(async () => null) },
          artifact,
          $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
        } as unknown as PrismaClient,
        artifacts: { put: vi.fn().mockResolvedValue({ id: "stored" }) } as unknown as ArtifactStore,
        events: { publishSpaceChange },
      },
      {
        spaceId: "space",
        userId: "owner",
        botId: "bot",
        runId: "run",
        filePath: "report.pdf",
        bytes: new Uint8Array([1]),
        operationId: "op",
      },
    );
    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith("space", "artifacts");
  });
  it("rejects generated output above a lower configured attachment limit before storage", async () => {
    const put = vi.fn();
    await expect(
      attachWorkspaceFileToThread(
        {
          prisma: {} as PrismaClient,
          artifacts: { put } as unknown as ArtifactStore,
          maxUploadSizeBytes: 3,
        },
        {
          spaceId: "space",
          userId: "owner",
          botId: "bot",
          runId: "run",
          filePath: "generated.mp4",
          bytes: new Uint8Array(4),
          operationId: "op",
        },
      ),
    ).rejects.toThrow("attachment limit");
    expect(put).not.toHaveBeenCalled();
  });
  it("does not start the computer for a turn without attachments", async () => {
    const computer = vi.fn(async () => ({}) as ComputerRef);
    const files = await materializeCurrentTurnFiles(
      {
        prisma: {} as PrismaClient,
        artifacts: {} as ArtifactStore,
        sandbox: {} as SandboxProvider,
      },
      [{ kind: "text", text: "Sweep the inbox" }],
      {
        context: {
          operationId: "run-1",
          traceId: "run-1",
          spaceId: "space-1",
          userId: "user-1",
          botId: "bot-1",
          signal: new AbortController().signal,
        },
        computer,
        computerMode: "team",
      },
    );
    expect(files).toEqual([]);
    expect(computer).not.toHaveBeenCalled();
  });
  it("materializes uploads above 10 MiB when allowed by the server", async () => {
    const bytes = new Uint8Array(11 * 1024 * 1024);
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const deps = {
      prisma: {
        run: { findUnique: vi.fn(async () => null) },
        artifact: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: "file-1",
              storageKey: "stored-1",
              name: "notes.txt",
              mimeType: "text/plain",
              size: bytes.length,
            },
          ]),
        },
      } as unknown as PrismaClient,
      artifacts: { get: vi.fn().mockResolvedValue(bytes) } as unknown as ArtifactStore,
      sandbox: { writeFile } as unknown as SandboxProvider,
      maxUploadSizeBytes: 12 * 1024 * 1024,
    };
    const blocks: MessageBlock[] = [
      {
        kind: "file",
        artifactId: "file-1",
        name: "notes.txt",
        mimeType: "text/plain",
        size: bytes.length,
      },
    ];
    const input = {
      context: {
        operationId: "run-1",
        traceId: "run-1",
        spaceId: "space-1",
        userId: "user-1",
        botId: "bot-1",
        signal: new AbortController().signal,
      },
      computer: async () =>
        ({ id: "computer-1", kind: "fake", providerRef: "fake-1" }) as ComputerRef,
      computerMode: "team" as const,
    };
    await expect(materializeCurrentTurnFiles(deps, blocks, input)).resolves.toHaveLength(1);
    expect(writeFile).toHaveBeenCalledOnce();
    writeFile.mockClear();
    await expect(
      materializeCurrentTurnFiles({ ...deps, maxUploadSizeBytes: 2 * 1024 * 1024 }, blocks, input),
    ).rejects.toThrow("2 MiB limit");
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("leaves out a file too large for the computer, says so, and copies the rest", async () => {
    const rows = [
      { id: "big", name: "talk.mp4", mimeType: "video/mp4", size: 20 * 1024 * 1024 },
      { id: "small", name: "notes.txt", mimeType: "text/plain", size: 4 },
    ].map((row) => ({ ...row, storageKey: row.id }));
    const blocks: MessageBlock[] = rows.map(({ id, name, mimeType, size }) => ({
      kind: "file",
      artifactId: id,
      name,
      mimeType,
      size,
    }));
    const get = vi.fn().mockResolvedValue(new Uint8Array(4));
    const writeFile = vi.fn();
    const deps = {
      prisma: {
        artifact: { findMany: vi.fn().mockResolvedValue(rows) },
      } as unknown as PrismaClient,
      artifacts: { get } as unknown as ArtifactStore,
      sandbox: { writeFile } as unknown as SandboxProvider,
    };
    const context = {
      operationId: "run-1",
      traceId: "run-1",
      spaceId: "space-1",
      userId: "user-1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };

    const copied = await materializeCurrentTurnFiles(deps, blocks, {
      context,
      computer: async () => ({ id: "computer-1", kind: "desktop" }) as ComputerRef,
      computerMode: "dedicated",
    });

    expect(copied.map((file) => file.name)).toEqual(["notes.txt"]);
    expect(get).toHaveBeenCalledExactlyOnceWith("small", context);
    expect(writeFile).toHaveBeenCalledOnce();
    const instruction = currentTurnFilesInstruction(
      await listCurrentTurnFiles(deps, blocks, context),
      sandboxKindCapabilities("desktop").maxFileBytes,
    );
    expect(instruction).toContain("talk.mp4");
    expect(instruction).not.toContain("attachments/big.mp4");
    expect(instruction).toContain('"attachments/small.txt"');
  });

  it.each(["none", "checkpoint", "commit"])(
    "checkpoints attachment creation in its transaction (failure: %s)",
    async (fail) => {
      const row = {
        id: "artifact",
        name: "generated.mp4",
        mimeType: "video/mp4",
        size: 4,
        storageKey: "stored",
      };
      const artifact = {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue(row),
      };
      const tx = { artifact, $queryRaw: vi.fn().mockResolvedValue([]) };
      const remove = vi.fn().mockResolvedValue(undefined);
      const onAttached = vi.fn(async (client, attached) => {
        expect(client).toBe(tx);
        expect(attached).toBe(row);
        if (fail === "checkpoint") throw new Error("checkpoint failed");
      });
      const result = attachWorkspaceFileToThread(
        {
          prisma: {
            run: { findUnique: vi.fn(async () => null) },
            artifact,
            $transaction: async (work: (client: typeof tx) => Promise<unknown>) => {
              const result = await work(tx);
              if (fail === "commit") throw new Error("lost commit response");
              return result;
            },
          } as unknown as PrismaClient,
          artifacts: {
            put: vi.fn().mockResolvedValue({ id: "stored" }),
            remove,
          } as unknown as ArtifactStore,
        },
        {
          spaceId: "space",
          userId: "owner",
          botId: "bot",
          runId: "run",
          filePath: "generated.mp4",
          bytes: new Uint8Array([1, 2, 3, 4]),
          operationId: "op",
          onAttached,
        },
      );
      if (fail === "commit") {
        await expect(result).rejects.toThrow("lost commit response");
        expect(remove).not.toHaveBeenCalled();
      } else if (fail === "checkpoint") {
        await expect(result).rejects.toThrow("checkpoint failed");
        expect(remove).toHaveBeenCalledWith("stored", expect.anything());
      } else {
        await expect(result).resolves.toMatchObject({
          artifactId: "artifact",
          block: { kind: "file", mimeType: "video/mp4" },
        });
        expect(remove).not.toHaveBeenCalled();
      }
      expect(onAttached).toHaveBeenCalledTimes(1);
    },
  );
  it("removes stored bytes when artifact metadata cannot be created", async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const failure = new Error("database unavailable");
    const artifact = {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockRejectedValue(failure),
    };
    const tx = { artifact, $queryRaw: vi.fn().mockResolvedValue([{ lock: "1" }]) };

    await expect(
      attachWorkspaceFileToThread(
        {
          prisma: {
            run: { findUnique: vi.fn(async () => null) },
            artifact,
            $transaction: async (run: (client: typeof tx) => Promise<unknown>) => run(tx),
          } as unknown as PrismaClient,
          artifacts: {
            put: vi.fn().mockResolvedValue({ id: "stored-1", hash: "hash" }),
            remove,
          } as unknown as ArtifactStore,
        },
        {
          spaceId: "workspace-1",
          userId: "user-1",
          botId: "bot-1",
          runId: "run-1",
          filePath: "report.pdf",
          bytes: new Uint8Array([1, 2, 3]),
          operationId: "attach-1",
        },
      ),
    ).rejects.toBe(failure);
    expect(remove).toHaveBeenCalledWith(
      "stored-1",
      expect.objectContaining({ spaceId: "workspace-1", botId: "bot-1" }),
    );
  });

  it.each([
    ["video/mp4", ".mp4"],
    ["audio/mpeg", ".mp3"],
    ["audio/wav", ".wav"],
    ["audio/ogg", ".ogg"],
    ["audio/mp4", ".m4a"],
    ["application/pdf", ".pdf"],
    ["application/zip", ".zip"],
    ["application/vnd.rar", ".rar"],
    ["application/x-7z-compressed", ".7z"],
  ])(
    "copies %s attachments into the bot workspace and describes their paths",
    async (mimeType, extension) => {
      const findMany = vi.fn().mockResolvedValue([
        {
          id: "artifact-1",
          spaceId: "workspace-1",
          botId: "bot-1",
          name: `../quarterly report${extension}`,
          mimeType,
          size: 4,
          storageKey: "stored-1",
        },
      ]);
      const get = vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3, 4]));
      const writeFile = vi.fn().mockResolvedValue(undefined);
      const markWorkspaceDirty = vi.fn();
      const context: AdapterContext & { botId: string } = {
        operationId: "run-1",
        traceId: "run-1",
        spaceId: "workspace-1",
        userId: "user-1",
        botId: "bot-1",
        runId: "run-1",
        signal: new AbortController().signal,
      };
      const computer: ComputerRef = {
        id: "computer-1",
        botId: "bot-1",
        kind: "fake",
        providerRef: "fake-1",
      };
      const blocks: MessageBlock[] = [
        {
          kind: "file",
          artifactId: "artifact-1",
          name: `../quarterly report${extension}`,
          mimeType,
          size: 4,
        },
      ];

      const files = await materializeCurrentTurnFiles(
        {
          prisma: { artifact: { findMany } } as unknown as PrismaClient,
          artifacts: { get } as unknown as ArtifactStore,
          sandbox: { writeFile } as unknown as SandboxProvider,
        },
        blocks,
        { context, computer: async () => computer, computerMode: "team", markWorkspaceDirty },
      );

      expect(get).toHaveBeenCalledWith("stored-1", context);
      expect(writeFile).toHaveBeenCalledWith(
        computer,
        {
          path: `bots/bot-1/attachments/artifact-1${extension}`,
          content: new Uint8Array([1, 2, 3, 4]),
        },
        context,
      );
      expect(markWorkspaceDirty).toHaveBeenCalledOnce();
      expect(markWorkspaceDirty.mock.invocationCallOrder[0]).toBeLessThan(
        writeFile.mock.invocationCallOrder[0]!,
      );
      expect(files).toEqual([
        {
          name: `../quarterly report${extension}`,
          mimeType,
          size: 4,
          path: `attachments/artifact-1${extension}`,
        },
      ]);
      expect(currentTurnFilesInstruction(files)).toContain(`"attachments/artifact-1${extension}"`);
    },
  );

  it("also materializes image attachments, not just files", async () => {
    // Inline vision alone would leave a bot unable to forward or hand the photo to a tool.
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "image-1",
        spaceId: "workspace-1",
        botId: "bot-1",
        name: "photo.png",
        mimeType: "image/png",
        size: 4,
        storageKey: "stored-image-1",
      },
    ]);
    const get = vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3, 4]));
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const files = await materializeCurrentTurnFiles(
      {
        prisma: { artifact: { findMany } } as unknown as PrismaClient,
        artifacts: { get } as unknown as ArtifactStore,
        sandbox: { writeFile } as unknown as SandboxProvider,
      },
      [
        {
          kind: "image",
          artifactId: "image-1",
          name: "photo.png",
          mimeType: "image/png",
        },
      ],
      {
        context: {
          operationId: "run-1",
          traceId: "run-1",
          spaceId: "workspace-1",
          userId: "user-1",
          botId: "bot-1",
          signal: new AbortController().signal,
        },
        computer: async () => ({
          id: "computer-1",
          botId: "bot-1",
          kind: "fake",
          providerRef: "fake-1",
        }),
        computerMode: "team",
      },
    );

    expect(get).toHaveBeenCalledWith("stored-image-1", expect.objectContaining({ botId: "bot-1" }));
    expect(writeFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: "computer-1" }),
      { path: "bots/bot-1/attachments/image-1.png", content: new Uint8Array([1, 2, 3, 4]) },
      expect.objectContaining({ botId: "bot-1" }),
    );
    expect(files).toEqual([
      { name: "photo.png", mimeType: "image/png", size: 4, path: "attachments/image-1.png" },
    ]);
  });
});

describe("recent thread files", () => {
  it.each(["team", "dedicated"] as const)(
    "preserves edited recent files and lists them in %s mode",
    async (computerMode) => {
      const block = {
        kind: "file" as const,
        artifactId: "notes",
        name: "notes.txt",
        mimeType: "text/plain",
        size: 8,
      };
      const get = vi.fn().mockRejectedValue(new Error("original unavailable"));
      const readFile = vi.fn().mockResolvedValue(new TextEncoder().encode("edited"));
      const writeFile = vi.fn();
      const markWorkspaceDirty = vi.fn();
      const files = await materializeRecentThreadFiles(
        {
          prisma: {
            run: { findUnique: vi.fn(async () => null) },
            artifact: {
              findMany: vi
                .fn()
                .mockResolvedValue([{ ...block, id: "notes", storageKey: "stored" }]),
            },
          } as unknown as PrismaClient,
          artifacts: { get } as unknown as ArtifactStore,
          sandbox: { readFile, writeFile } as unknown as SandboxProvider,
        },
        [{ id: "earlier", role: "user" }],
        [{ id: "earlier", blocks: [block] }],
        {
          context: {
            operationId: "run",
            traceId: "run",
            spaceId: "space",
            userId: "user",
            botId: "bot",
            signal: new AbortController().signal,
          },
          computer: async () =>
            ({ id: "computer", kind: "fake", providerRef: "fake" }) as ComputerRef,
          computerMode,
          maxTurns: 3,
          markWorkspaceDirty,
        },
      );
      expect(readFile).toHaveBeenCalledWith(
        expect.anything(),
        computerMode === "team" ? "bots/bot/attachments/notes.txt" : "attachments/notes.txt",
        expect.anything(),
      );
      expect(get).not.toHaveBeenCalled();
      expect(writeFile).not.toHaveBeenCalled();
      expect(markWorkspaceDirty).not.toHaveBeenCalled();
      expect(recentThreadFilesInstruction(files)).toContain('"attachments/notes.txt"');
    },
  );

  it.each([4, 10])(
    "lists and copies the same newest files up to the configured count %i",
    async (maxAttachmentsPerMessage) => {
      const blocks = Array.from({ length: 10 }, (_, i) => ({
        kind: "image" as const,
        artifactId: `pic-${i}`,
        name: `pic-${i}.png`,
        mimeType: "image/png",
      }));
      const history = [{ id: "previous", role: "user" }];
      const messages = [{ id: "previous", blocks }];
      const writeFile = vi.fn();
      const deps = {
        maxAttachmentsPerMessage,
        prisma: {
          run: { findUnique: vi.fn(async () => null) },
          artifact: {
            findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
              blocks
                .filter((b) => where.id.in.includes(b.artifactId))
                .map((b) => ({ ...b, id: b.artifactId, size: 1, storageKey: b.artifactId })),
            ),
          },
        } as unknown as PrismaClient,
        artifacts: {
          get: vi.fn().mockResolvedValue(new Uint8Array(1)),
        } as unknown as ArtifactStore,
        sandbox: {
          readFile: vi.fn().mockRejectedValue(new Error("not yet copied")),
          writeFile,
        } as unknown as SandboxProvider,
      };
      const input = {
        context: {
          operationId: "run",
          traceId: "run",
          spaceId: "space",
          userId: "user",
          botId: "bot",
          signal: new AbortController().signal,
        },
        computer: async () =>
          ({ id: "computer", kind: "fake", providerRef: "fake" }) as ComputerRef,
        computerMode: "dedicated" as const,
        maxTurns: 3,
      };
      const listed = await listRecentThreadFiles(deps, history, messages, input);
      const expected = blocks
        .slice(-maxAttachmentsPerMessage)
        .reverse()
        .map((b) => `attachments/${b.name}`);
      expect(listed.map((f) => f.path)).toEqual(expected);
      const copied = await materializeRecentThreadFiles(deps, history, messages, input);
      expect(copied).toEqual(listed);
      expect(writeFile.mock.calls.map(([, file]) => file.path)).toEqual(expected);
    },
  );

  it.each([1, 3])("counts successful files within %s eligible turns", async (maxTurns) => {
    const block = (id: string): MessageBlock => ({
      kind: "file",
      artifactId: id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      size: 3,
    });
    const findMany = vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.map((id) => ({
        id,
        name: `${id}.txt`,
        mimeType: "text/plain",
        size: 3,
        storageKey: id,
      })),
    );
    const get = vi.fn(async (id: string) => {
      if (id.startsWith("missing")) throw new Error("unreadable");
      return new Uint8Array([1, 2, 3]);
    });
    const readFile = vi.fn(async (_computer, path: string) => {
      if (path.endsWith("existing.txt")) return new Uint8Array();
      throw new Error("existence check failed");
    });
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const markWorkspaceDirty = vi.fn();
    const files = await materializeRecentThreadFiles(
      {
        prisma: { artifact: { findMany } } as unknown as PrismaClient,
        artifacts: { get } as unknown as ArtifactStore,
        sandbox: { readFile, writeFile } as unknown as SandboxProvider,
      },
      ["outside", "old", "middle", "new", "current"].map((id) => ({ id, role: "user" })),
      [
        { id: "outside", blocks: [block("outside")] },
        { id: "old", blocks: [block("extra"), block("last")] },
        { id: "middle", blocks: [block("second"), block("first"), block("existing")] },
        {
          id: "new",
          blocks: Array.from({ length: ATTACHMENT_MAX_COUNT }, (_, i) => block(`missing-${i}`)),
        },
        { id: "current", blocks: [block("current")] },
      ],
      {
        context: {
          operationId: "run",
          traceId: "run",
          spaceId: "space",
          userId: "user",
          botId: "bot",
          signal: new AbortController().signal,
        },
        computer: async () =>
          ({ id: "computer", kind: "fake", providerRef: "fake" }) as ComputerRef,
        computerMode: "team",
        maxTurns,
        skipMessageId: "current",
        markWorkspaceDirty,
      },
    );
    expect(files.map((file) => file.name)).toEqual(
      maxTurns === 1 ? [] : ["existing.txt", "first.txt", "second.txt", "last.txt"],
    );
    expect(files).toHaveLength(maxTurns === 1 ? 0 : ATTACHMENT_MAX_COUNT);
    expect(writeFile).toHaveBeenCalledTimes(maxTurns === 1 ? 0 : 3);
    expect(markWorkspaceDirty).not.toHaveBeenCalled();
    expect(get.mock.calls.map(([id]) => id)).toEqual([
      "missing-3",
      "missing-2",
      "missing-1",
      "missing-0",
      ...(maxTurns === 1 ? [] : ["first", "second", "last"]),
    ]);
  });

  it.each([
    [2, ["upload.png"]],
    [3, []],
  ])(
    "lists an old upload only within the last 3 user turns, after %s text-only turns",
    async (textTurns, listed) => {
      const upload: MessageBlock = {
        kind: "image",
        artifactId: "upload",
        name: "upload.png",
        mimeType: "image/png",
      };
      const textIds = Array.from({ length: textTurns }, (_, i) => `text-${i}`);
      const history = ["upload", ...textIds.flatMap((id) => [id, `reply-${id}`]), "current"].map(
        (id) => ({ id, role: id.startsWith("reply-") ? "assistant" : "user" }),
      );
      const messages = [
        { id: "upload", blocks: [upload] },
        ...textIds.map((id) => ({ id, blocks: [{ kind: "text" as const, text: id }] })),
      ];
      const files = await materializeRecentThreadFiles(
        {
          prisma: {
            run: { findUnique: vi.fn(async () => null) },
            artifact: {
              findMany: vi.fn().mockResolvedValue([
                {
                  id: "upload",
                  name: "upload.png",
                  mimeType: "image/png",
                  size: 3,
                  storageKey: "stored-upload",
                },
              ]),
            },
          } as unknown as PrismaClient,
          artifacts: {
            get: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
          } as unknown as ArtifactStore,
          sandbox: {
            readFile: vi.fn().mockRejectedValue(new Error("missing")),
            writeFile: vi.fn().mockResolvedValue(undefined),
          } as unknown as SandboxProvider,
        },
        history,
        messages,
        {
          context: {
            operationId: "run",
            traceId: "run",
            spaceId: "space",
            userId: "user",
            botId: "bot",
            signal: new AbortController().signal,
          },
          computer: async () =>
            ({ id: "computer", kind: "fake", providerRef: "fake" }) as ComputerRef,
          computerMode: "team",
          maxTurns: 3,
          skipMessageId: "current",
        },
      );
      expect(files.map((file) => file.name)).toEqual(listed);
    },
  );

  it("copies attachments from earlier turns the run is answering, skipping unreadable ones", async () => {
    const findMany = vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in[0] === "image-1"
        ? [
            {
              id: "image-1",
              name: "screenshot.png",
              mimeType: "image/png",
              size: 3,
              storageKey: "stored-image-1",
            },
          ]
        : [],
    );
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const context = {
      operationId: "run-1",
      traceId: "run-1",
      spaceId: "space-1",
      userId: "user-1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    const files = await materializeRecentThreadFiles(
      {
        prisma: { artifact: { findMany } } as unknown as PrismaClient,
        artifacts: {
          get: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
        } as unknown as ArtifactStore,
        sandbox: {
          writeFile,
          readFile: vi.fn().mockRejectedValue(new Error("missing")),
        } as unknown as SandboxProvider,
      },
      [
        { id: "transcript-image", role: "user" },
        { id: "reply", role: "assistant" },
        { id: "transcript-request", role: "user" },
        { id: "run-message", role: "user" },
      ],
      [
        {
          id: "transcript-image",
          blocks: [
            { kind: "text", text: "here it is" },
            {
              kind: "image",
              artifactId: "image-1",
              name: "screenshot.png",
              mimeType: "image/png",
              skipModel: true,
            },
            { kind: "image", artifactId: "deleted-1", name: "old.png", mimeType: "image/png" },
          ],
        },
        { id: "reply", blocks: [{ kind: "text", text: "I can see it" }] },
        { id: "transcript-request", blocks: [{ kind: "text", text: "put it in Linear" }] },
        { id: "run-message", blocks: [{ kind: "text", text: "Slack message: put it in Linear" }] },
      ],
      {
        context,
        computer: async () =>
          ({ id: "computer-1", kind: "fake", providerRef: "fake-1" }) as ComputerRef,
        computerMode: "team",
        maxTurns: 3,
      },
    );

    expect(writeFile).toHaveBeenCalledOnce();
    expect(writeFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: "computer-1" }),
      { path: "bots/bot-1/attachments/image-1.png", content: new Uint8Array([1, 2, 3]) },
      context,
    );
    expect(recentThreadFilesInstruction(files)).toBe(
      [
        "Files attached earlier in this conversation are also on your computer:",
        '- "screenshot.png" (image/png, 3 bytes): "attachments/image-1.png"',
      ].join("\n"),
    );
  });
});

describe("files listed by history tools", () => {
  it("marks the workspace dirty for a new copy so the run checkpoint keeps it", async () => {
    const block = {
      kind: "file" as const,
      artifactId: "lease",
      name: "lease.md",
      mimeType: "text/markdown",
      size: 5,
    };
    const writeFile = vi.fn();
    const markWorkspaceDirty = vi.fn();
    const deps = {
      prisma: {
        run: { findUnique: vi.fn(async () => null) },
        artifact: {
          findMany: vi.fn().mockResolvedValue([{ ...block, id: "lease", storageKey: "stored" }]),
        },
      } as unknown as PrismaClient,
      artifacts: { get: vi.fn().mockResolvedValue(new Uint8Array(5)) } as unknown as ArtifactStore,
      sandbox: {
        readFile: vi.fn().mockRejectedValue(new Error("missing")),
        writeFile,
      } as unknown as SandboxProvider,
    };
    const input = {
      context: {
        operationId: "run",
        traceId: "run",
        spaceId: "space",
        userId: "user",
        botId: "bot",
        signal: new AbortController().signal,
      },
      computer: async () => ({ id: "computer", kind: "fake", providerRef: "fake" }) as ComputerRef,
      computerMode: "dedicated" as const,
      markWorkspaceDirty,
    };
    const files = await materializeEarlierFiles(deps, [block], input);
    expect(files.map((file) => file.path)).toEqual(["attachments/lease.md"]);
    expect(writeFile).toHaveBeenCalledOnce();
    expect(markWorkspaceDirty).toHaveBeenCalledOnce();
    // Recent-turn files are copied again on every computer start, so they stay out of it.
    markWorkspaceDirty.mockClear();
    await materializeRecentThreadFiles(
      deps,
      [{ id: "m", role: "user" }],
      [{ id: "m", blocks: [block] }],
      {
        ...input,
        maxTurns: 3,
      },
    );
    expect(markWorkspaceDirty).not.toHaveBeenCalled();
  });
});

describe("earlier file queue", () => {
  const file = (artifactId: string) => ({
    kind: "file" as const,
    artifactId,
    name: `${artifactId}.md`,
    mimeType: "text/markdown",
    size: 1,
  });

  it("keeps the newest listings, once each, and queues a file again after it was taken", () => {
    const queue = createEarlierFileQueue(2);
    queue.add([file("a"), file("b"), file("a")]);
    queue.add([file("c")]);
    expect(queue.take().map((f) => f.artifactId)).toEqual(["a", "c"]);
    expect(queue.take()).toEqual([]);
    // Listing it again retries a copy that failed.
    queue.add([file("a")]);
    expect(queue.take().map((f) => f.artifactId)).toEqual(["a"]);
  });

  it("skips files already copied to this computer until a new one starts", () => {
    const queue = createEarlierFileQueue();
    queue.add([file("a"), file("b")]);
    const taken = queue.take();
    queue.copiedTo(taken, [
      { name: "a.md", mimeType: "text/markdown", size: 1, path: "attachments/a.md" },
    ]);
    queue.add([file("a"), file("b")]);
    expect(queue.take().map((f) => f.artifactId)).toEqual(["b"]);
    queue.computerStarted();
    queue.add([file("a")]);
    expect(queue.take().map((f) => f.artifactId)).toEqual(["a"]);
  });
});
