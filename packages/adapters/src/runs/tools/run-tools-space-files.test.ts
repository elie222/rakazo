import {
  outsideRunToolRequiresApproval,
  planActionGate,
  toolRequiresApproval,
  toolResultTaintsRun,
} from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { prepareToolRequest } from "./run-tool-request.js";
import {
  COMPUTER_TOOL_NAMES,
  selectBuiltinToolsForRun,
  unavailableBuiltinToolReasons,
} from "./run-tool-selection.js";
import { computerUnavailableToolReason } from "./run-tool-selection.prompt.js";
import { prepareFileShare, spaceFileTools } from "./run-tools-space-files.js";

const offeredNames = (patch: Partial<Parameters<typeof selectBuiltinToolsForRun>[0]> = {}) =>
  selectBuiltinToolsForRun({
    graphicalToolsAllowed: false,
    groupId: null,
    trigger: "user",
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
    ...patch,
  }).map((tool) => tool.name);

describe("space file tool policy", () => {
  it("asks before making or turning off a public link", () => {
    expect(toolRequiresApproval("share_file_link", false)).toBe(true);
    expect(toolRequiresApproval("stop_file_link", false)).toBe(true);
    expect(toolRequiresApproval("list_space_files", false)).toBe(false);
    expect(toolRequiresApproval("open_space_file", false)).toBe(false);
    // A message from another bot is not a webhook, so only the built-in list holds these.
    expect(outsideRunToolRequiresApproval("bot_message", "stop_file_link")).toBe(false);
    expect(outsideRunToolRequiresApproval("webhook", "stop_file_link")).toBe(true);
    expect(
      planActionGate({
        resolved: { decision: "allow", source: "default", matchingRules: [], decisiveRules: [] },
        mode: "ask",
        consequential: toolRequiresApproval("stop_file_link", false),
        checkerConfigured: false,
      }),
    ).toBe("ask");
    expect(toolResultTaintsRun("list_space_files")).toBe(true);
    expect(toolResultTaintsRun("open_space_file")).toBe(true);
    expect(toolResultTaintsRun("share_file_link")).toBe(false);
    expect(toolResultTaintsRun("stop_file_link")).toBe(false);
  });

  it("offers the tools in an owner chat but never after another person's chat-app message", () => {
    const names = (messagingChannelRun: boolean) =>
      offeredNames({
        trigger: messagingChannelRun ? "messaging" : "user",
        messagingChannelRun,
      });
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

  it("withholds a public link when this process cannot make one", () => {
    const names = offeredNames({ fileLinks: false });
    expect(names).not.toContain("share_file_link");
    expect(names).not.toContain("stop_file_link");
    expect(names).toContain("list_space_files");
    expect(names).toContain("open_space_file");
  });

  it("treats opening a space file as work on the bot's computer", () => {
    expect(COMPUTER_TOOL_NAMES.has("open_space_file")).toBe(true);
    const names = offeredNames({ computerAvailable: false, graphicalToolsAllowed: false });
    expect(names).not.toContain("open_space_file");
    expect(names).toContain("list_space_files");
    expect(names).toContain("share_file_link");
    expect(
      unavailableBuiltinToolReasons(
        { groupId: null, trigger: "user", computerAvailable: false },
        names.map((name) => ({ name })),
      ).open_space_file,
    ).toBe(computerUnavailableToolReason("open_space_file"));
  });
});

function sqlText(value: unknown): string {
  if (value && typeof value === "object" && "strings" in value && "values" in value) {
    const sql = value as { strings: readonly string[]; values: readonly unknown[] };
    return sql.strings
      .map((part, index) => part + (index < sql.values.length ? sqlText(sql.values[index]) : ""))
      .join("");
  }
  return "";
}

describe("space file tools without their dependencies", () => {
  const finish = (name: string, args: Record<string, unknown>) =>
    ({ name, args, executionId: "e", finish: (result: unknown) => result }) as never;

  it("refuses to open a file before reading it when no computer is configured", async () => {
    let read = false;
    const ctx = {
      computer: {
        available: false,
        get: async () => {
          throw new Error("computer started");
        },
      },
      deps: {
        artifacts: {
          get: async () => {
            read = true;
            return new Uint8Array();
          },
        },
        prisma: {
          artifact: {
            findFirst: async () => {
              throw new Error("looked up");
            },
          },
        },
      },
    } as never;
    expect(
      await spaceFileTools.open_space_file!(ctx, finish("open_space_file", { artifact_id: "art" })),
    ).toEqual({
      error: computerUnavailableToolReason("open_space_file"),
    });
    expect(read).toBe(false);
  });

  it("refuses a link before approval when no web origin is configured", async () => {
    const ctx = {
      state: {},
      bot: {},
      source: {},
      tools: { builtins: [] },
      deps: {},
      run: { trigger: "bot_message" },
    } as never;
    for (const name of ["share_file_link", "stop_file_link"]) {
      expect(
        await prepareToolRequest(ctx, {
          name,
          args: { artifact_id: "art" },
          executionId: "e",
        } as never),
      ).toEqual({ error: "Download links are unavailable here." });
    }
  });

  it("refuses a public link for a file the run's user did not add", async () => {
    const ctx = {
      deps: {
        prisma: {
          artifact: {
            findFirst: async () => ({
              id: "file-1",
              rootArtifactId: null,
              userId: "owner",
              botId: null,
              name: "notes.txt",
              mimeType: "text/plain",
              size: 1,
              version: 1,
              storageKey: "blob",
            }),
          },
          bot: { findFirst: async () => null },
          spaceMember: { findUnique: async () => ({ role: "member" }) },
        },
        secretStore: {},
        webOrigin: "https://app.example",
      },
      run: { spaceId: "space-1", userId: "member" },
      context: { signal: new AbortController().signal },
      secrets: [],
    } as never;
    const refused = {
      error:
        "Only the person who added this file, or the space owner, can change who can download it",
    };
    expect(
      await spaceFileTools.share_file_link!(
        ctx,
        finish("share_file_link", { artifact_id: "file-1" }),
      ),
    ).toEqual(refused);
    const request = {
      name: "share_file_link",
      args: { artifact_id: "file-1" },
      fleetSummary: { title: "should not be asked" },
    };
    expect(await prepareFileShare(ctx, request as never)).toEqual(refused);
    expect(request.fleetSummary).toEqual({ title: "should not be asked" });
  });

  it("lists only files from bots the run's user can see", async () => {
    const queries: unknown[] = [];
    const ctx = {
      deps: {
        prisma: {
          spaceMember: { findUnique: async () => ({ role: "member" }) },
          bot: { findMany: async () => [] },
          $queryRaw: async (query: unknown) => {
            queries.push(query);
            return [];
          },
        },
      },
      run: { spaceId: "space-1", userId: "member" },
    } as never;
    expect(await spaceFileTools.list_space_files!(ctx, finish("list_space_files", {}))).toEqual({
      files: [],
    });
    expect(sqlText(queries[0])).toContain("bot_members");
    const ownerQueries: unknown[] = [];
    const owner = {
      deps: {
        prisma: {
          spaceMember: { findUnique: async () => ({ role: "owner" }) },
          bot: { findMany: async () => [] },
          $queryRaw: async (query: unknown) => {
            ownerQueries.push(query);
            return [];
          },
        },
      },
      run: { spaceId: "space-1", userId: "owner" },
    } as never;
    await spaceFileTools.list_space_files!(owner, finish("list_space_files", { bot_id: "bot-1" }));
    expect(sqlText(ownerQueries[0])).not.toContain("bot_members");
  });

  it("reports a link as unavailable without a web origin", async () => {
    const ctx = { deps: {}, run: { spaceId: "space-1", userId: "user-1" } } as never;
    expect(
      await spaceFileTools.share_file_link!(ctx, finish("share_file_link", { artifact_id: "art" })),
    ).toEqual({ error: "Download links are unavailable here." });
    expect(
      await spaceFileTools.stop_file_link!(ctx, finish("stop_file_link", { artifact_id: "art" })),
    ).toEqual({ error: "Download links are unavailable here." });
  });
});
