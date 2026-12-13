import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { fileTools } from "./run-tools-files.js";
import { memoryTools } from "./run-tools-memory.js";

function fixture() {
  const row = {
    id: "a1",
    name: "sample.wav",
    mimeType: "audio/wav",
    size: 3,
    storageKey: "fixture",
  };
  const message = {
    id: "cmw3l7emsa1sfb5bml8d0doe0",
    seq: 3,
    role: "user",
    createdAt: new Date(0),
    runId: null,
    replyToMessageId: null,
    blocks: [{ kind: "file", artifactId: row.id, name: row.name }],
  };
  const findMany = vi.fn().mockResolvedValue([row]);
  const getBounded = vi.fn().mockResolvedValue(Buffer.from("abc"));
  const readFile = vi.fn().mockResolvedValue(Buffer.from("def"));
  const get = vi.fn();
  const readMedia = vi.fn(async (_data: Uint8Array, _mime: string) => ({ duration_seconds: 1 }));
  const ctx = {
    context: { spaceId: "space", signal: new AbortController().signal },
    run: { botId: "bot", spaceId: "space", threadId: "chat", trigger: "user" },
    thread: { groupId: null },
    bot: { id: "bot" },
    secrets: [],
    source: { myChatsAllowed: true },
    trust: { receivedOutsideMessage: async () => false },
    computer: { stored: { kind: "boat" }, copyEarlierFiles: vi.fn(), mode: "team", get, lazy: {} },
    deps: {
      prisma: {
        $queryRaw: vi.fn().mockResolvedValue([message]),
        run: { findMany: vi.fn().mockResolvedValue([]) },
        artifact: { findMany },
      },
      artifacts: { getBounded },
      sandbox: { readFile },
    },
  } as unknown as RunContext;
  const history = (args: Record<string, unknown> = {}) =>
    memoryTools.read_history!(ctx, {
      name: "read_history",
      args: { messageId: message.id, ...args },
      finish: async (result: unknown) => result,
    } as unknown as ToolCall);
  const read = (args: Record<string, unknown>, enabled = true) =>
    fileTools.read_file!(ctx, {
      name: "read_file",
      args,
      observer: enabled ? { readMedia } : undefined,
    } as unknown as ToolCall);
  return { ctx, history, read, findMany, getBounded, get, readFile, readMedia, row };
}

describe("read_file media authority", () => {
  const id = { attachmentId: "a1" };
  it("requires a current-chat hit in this run, reads the bounded original, and never starts the computer", async () => {
    const f = fixture();
    expect(await f.read(id)).toHaveProperty("error");
    expect(f.findMany).not.toHaveBeenCalled();
    await f.history();
    expect(await f.read(id)).toMatchObject({ duration_seconds: 1 });
    expect(f.findMany).toHaveBeenLastCalledWith({
      where: { spaceId: "space", id: { in: ["a1"] } },
    });
    expect(f.getBounded).toHaveBeenCalledWith("fixture", f.ctx.context, 3);
    expect(f.readMedia).toHaveBeenCalledWith(Buffer.from("abc"), "audio/wav");
    expect(await f.read({ ...id, path: "other.wav" })).toHaveProperty("error");
    expect(await f.read(id, false)).toHaveProperty("error");
    expect(await fixture().read(id)).toHaveProperty("error");
    expect(f.get).not.toHaveBeenCalled();
    expect(f.readMedia).toHaveBeenCalledTimes(1);
  });
  it("does not promote a cross-chat history page to an original grant", async () => {
    const f = fixture();
    const page = await f.history({ threadId: "cmw3l7emsa1sfb5bml8d0doe1" });
    expect(page).toHaveProperty("messages.0.attachments.0.artifactId", "a1");
    expect(await f.read(id)).toHaveProperty("error");
    expect(f.getBounded).not.toHaveBeenCalled();
  });
  it("rejects deleted, substituted, oversized or truncated originals", async () => {
    const f = fixture();
    await f.history();
    for (const rows of [
      [],
      [{ ...f.row, mimeType: "video/mp4" }],
      [{ ...f.row, size: 11 * 1024 * 1024 }],
    ]) {
      f.findMany.mockResolvedValueOnce(rows);
      expect(await f.read(id)).toHaveProperty("error");
    }
    expect(f.getBounded).not.toHaveBeenCalled();
    f.getBounded.mockResolvedValueOnce(Buffer.from("ab"));
    expect(await f.read(id)).toHaveProperty("error");
    expect(f.readMedia).not.toHaveBeenCalled();
  });
  it("uses existing Team workspace paths and enforces the smaller deployment limit even for a misbehaving sandbox", async () => {
    const f = fixture();
    expect(await f.read({ path: "sample.wav" })).toMatchObject({ duration_seconds: 1 });
    expect(f.readFile).toHaveBeenCalledWith(undefined, "bots/bot/sample.wav", f.ctx.context, {
      maxBytes: 10 * 1024 * 1024,
    });
    expect(f.readMedia).toHaveBeenCalledWith(Buffer.from("def"), "audio/wav");
    f.ctx.deps.maxUploadSizeBytes = 2;
    expect(await f.read({ path: "shared/a.mp4" })).toHaveProperty("error");
    expect(f.readFile).toHaveBeenLastCalledWith(undefined, "shared/a.mp4", f.ctx.context, {
      maxBytes: 2,
    });
    expect(f.readMedia).toHaveBeenCalledTimes(1);
  });
});
