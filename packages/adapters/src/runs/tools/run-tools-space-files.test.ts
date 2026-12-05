import { toolRequiresApproval, toolResultTaintsRun } from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { selectBuiltinToolsForRun } from "./run-tool-selection.js";

const querySpaceFiles = vi.fn();
const setFileShare = vi.fn();
vi.mock("@rakazo/db", async (importActual) => ({
  ...(await importActual<typeof import("@rakazo/db")>()),
  querySpaceFiles: (...args: unknown[]) => querySpaceFiles(...args),
}));
vi.mock("../../storage/file-shares.js", () => ({
  setFileShare: (...args: unknown[]) => setFileShare(...args),
}));
vi.mock("./run-tools-computer.js", () => ({ recordComputerAction: vi.fn(async () => undefined) }));

const { spaceFileTools, prepareFileShare } = await import("./run-tools-space-files.js");

const file = {
  id: "art-2",
  name: "plan.txt",
  mimeType: "text/plain",
  size: 5,
  version: 2,
  storageKey: "blob-2",
};

function context(overrides: Record<string, unknown> = {}) {
  const writeFile = vi.fn(async () => undefined);
  const artifact = {
    findFirst: vi
      .fn()
      .mockResolvedValueOnce({ id: "art-1", rootArtifactId: null })
      .mockResolvedValueOnce(file),
  };
  return {
    ctx: {
      deps: {
        prisma: {
          artifact,
          bot: { findMany: vi.fn(async () => [{ id: "bot-2", name: "Scout" }]) },
        },
        artifacts: { get: vi.fn(async () => new Uint8Array([1, 2, 3, 4, 5])) },
        sandbox: { writeFile },
        secretStore: {},
        webOrigin: "https://app.example.test",
        ...overrides,
      },
      run: { spaceId: "space-1", userId: "user-1" },
      bot: { id: "bot-1" },
      context: { signal: new AbortController().signal },
      computer: { mode: "team", get: async () => ({}), checkpoint: { markDirty: vi.fn() } },
      secrets: [],
    } as never,
    artifact,
    writeFile,
  };
}
const call = (args: Record<string, unknown>) =>
  ({ name: "x", args, executionId: "e", finish: (result: unknown) => result }) as never;

describe("space file tools", () => {
  beforeEach(() => {
    querySpaceFiles.mockReset();
    setFileShare.mockReset();
  });

  it("lists the Space's files through the one query the Artifacts tab uses", async () => {
    querySpaceFiles.mockResolvedValue([
      {
        id: "art-2",
        familyId: "art-1",
        botId: "bot-2",
        name: "plan.txt",
        mimeType: "text/plain",
        size: 5,
        versionCount: 2,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);
    const { ctx } = context();
    const result = await spaceFileTools.list_space_files!(ctx, call({ query: " plan " }));
    expect(querySpaceFiles).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ spaceId: "space-1", nameContains: "plan" }),
    );
    expect(result).toEqual({
      files: [
        {
          id: "art-1",
          name: "plan.txt",
          type: "text/plain",
          size: 5,
          versions: 2,
          madeBy: "Scout",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
  });

  it("copies the newest version into the workspace, finding the file only in the run's Space", async () => {
    const { ctx, artifact, writeFile } = context();
    const result = await spaceFileTools.open_space_file!(ctx, call({ artifact_id: "art-1" }));
    expect(artifact.findFirst.mock.calls[0]![0].where).toMatchObject({
      id: "art-1",
      spaceId: "space-1",
    });
    expect(result).toMatchObject({ path: "attachments/art-2.txt", version: 2, name: "plan.txt" });
    expect(writeFile).toHaveBeenCalledTimes(1);
  });

  it("answers a file outside the Space as not found", async () => {
    const { ctx } = context();
    (
      ctx as never as { deps: { prisma: { artifact: { findFirst: unknown } } } }
    ).deps.prisma.artifact.findFirst = vi.fn(async () => null);
    expect(await spaceFileTools.open_space_file!(ctx, call({ artifact_id: "other" }))).toEqual({
      error: "No file with this id in this Space.",
    });
  });

  it("makes and stops a link, and reports a missing file plainly", async () => {
    const { ctx } = context();
    setFileShare.mockResolvedValueOnce("https://app.example.test/api/v1/files/shared/t/plan.txt");
    expect(await spaceFileTools.share_file_link!(ctx, call({ artifact_id: "art-1" }))).toEqual({
      url: "https://app.example.test/api/v1/files/shared/t/plan.txt",
    });
    setFileShare.mockResolvedValueOnce(null);
    expect(await spaceFileTools.stop_file_link!(ctx, call({ artifact_id: "art-1" }))).toEqual({
      ok: true,
    });
    setFileShare.mockRejectedValueOnce(new IsolationError());
    expect(await spaceFileTools.share_file_link!(ctx, call({ artifact_id: "x" }))).toEqual({
      error: "No file with this id in this Space.",
    });
  });

  it("is unavailable without a web origin", async () => {
    const { ctx } = context({ webOrigin: undefined });
    expect(await spaceFileTools.share_file_link!(ctx, call({ artifact_id: "art-1" }))).toEqual({
      error: "Download links are unavailable here.",
    });
  });

  it("names the file on the approval card", async () => {
    const { ctx } = context();
    const request = {
      name: "share_file_link",
      args: { artifact_id: "art-1" },
      nextApprovedTool: undefined,
      fleetSummary: undefined,
    };
    expect(await prepareFileShare(ctx, request as never)).toBeUndefined();
    expect(request.fleetSummary).toMatchObject({
      title: "Make “plan.txt” a public download link?",
    });
  });
});

describe("space file tool policy", () => {
  it("asks before making a public link, but not before turning one off or looking", () => {
    expect(toolRequiresApproval("share_file_link", false)).toBe(true);
    expect(toolRequiresApproval("stop_file_link", false)).toBe(false);
    expect(toolRequiresApproval("list_space_files", false)).toBe(false);
    expect(toolResultTaintsRun("list_space_files")).toBe(true);
    expect(toolResultTaintsRun("open_space_file")).toBe(true);
    expect(toolResultTaintsRun("share_file_link")).toBe(false);
  });

  it("offers the tools in an owner chat but never after another person's chat-app message", () => {
    const names = (messagingChannelRun: boolean) =>
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: null,
        trigger: messagingChannelRun ? "messaging" : "user",
        semanticMemoryEnabled: false,
        messagingChannelRun,
      }).map((tool) => tool.name);
    expect(names(false)).toEqual(
      expect.arrayContaining([
        "list_space_files",
        "open_space_file",
        "share_file_link",
        "stop_file_link",
      ]),
    );
    expect(
      names(true).filter((name) => name.endsWith("space_file") || name.includes("file_link")),
    ).toEqual([]);
    expect(names(true)).not.toContain("list_space_files");
  });
});
