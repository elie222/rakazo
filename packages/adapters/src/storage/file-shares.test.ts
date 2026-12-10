import type { SecretStore } from "@rakazo/adapter-kit";
import { IsolationError } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import type { FileShareDeps } from "./file-shares.js";
import { FileShareForbiddenError, readFileShare, setFileShare } from "./file-shares.js";

const signal = new AbortController().signal;
const spaceId = "space-1";

function row(userId: string, botId: string | null = "bot-1") {
  return {
    id: "file-1",
    rootArtifactId: null as string | null,
    userId,
    botId,
    name: "notes.txt",
    mimeType: "text/plain",
    size: 4,
    version: 1,
    storageKey: "blob",
  };
}

function depsFor(options: {
  userId: string;
  botOwnerId?: string;
  role?: string;
  missing?: boolean;
}): FileShareDeps {
  const file = row(options.userId, options.botOwnerId ? "bot-1" : null);
  return {
    webOrigin: "https://app.example",
    secrets: {} as SecretStore,
    prisma: {
      artifact: {
        findFirst: async () => (options.missing ? null : file),
      },
      artifactShare: { findUnique: async () => null },
      bot: {
        findFirst: async (args: { where: { userId: string } }) =>
          args.where.userId === options.botOwnerId ? { id: "bot-1" } : null,
      },
      spaceMember: {
        findUnique: async () => (options.role ? { role: options.role } : null),
      },
    } as unknown as FileShareDeps["prisma"],
  };
}

describe("file share access", () => {
  const owner = { spaceId, userId: "owner" };
  const member = { spaceId, userId: "member" };
  const spaceOwner = { spaceId, userId: "space-owner" };
  const botOwner = { spaceId, userId: "bot-owner" };

  it("lets the person who added the file read whether it has a link", async () => {
    await expect(readFileShare(depsFor({ userId: "owner" }), owner, "file-1")).resolves.toBeNull();
  });

  it("refuses another member of the same space", async () => {
    const deps = depsFor({ userId: "owner", role: "member" });
    await expect(readFileShare(deps, member, "file-1")).rejects.toBeInstanceOf(
      FileShareForbiddenError,
    );
    await expect(
      setFileShare(deps, member, { artifactId: "file-1", shared: true }, signal),
    ).rejects.toBeInstanceOf(FileShareForbiddenError);
    await expect(
      setFileShare(deps, member, { artifactId: "file-1", shared: false }, signal),
    ).rejects.toBeInstanceOf(FileShareForbiddenError);
  });

  it("lets the space owner and the bot's owner", async () => {
    await expect(
      readFileShare(depsFor({ userId: "owner", role: "owner" }), spaceOwner, "file-1"),
    ).resolves.toBeNull();
    await expect(
      readFileShare(depsFor({ userId: "someone", botOwnerId: "bot-owner" }), botOwner, "file-1"),
    ).resolves.toBeNull();
  });

  it("still hides a file the space does not list", async () => {
    const deps = depsFor({ userId: "owner", missing: true });
    await expect(readFileShare(deps, owner, "missing")).rejects.toBeInstanceOf(IsolationError);
  });
});
