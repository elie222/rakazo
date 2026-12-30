import { describe, expect, it, vi } from "vitest";
import {
  LISTED_ARTIFACT,
  resolveNextArtifactVersion,
  withResolvedArtifactVersion,
} from "./artifact-versions.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";

function versionConflict(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "test",
  });
}

const params = {
  spaceId: "space-1",
  botId: "bot-1",
  name: "Q3 Content Calendar",
};

describe("resolveNextArtifactVersion", () => {
  it("starts a new family at version 1 when nothing matches", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const prisma = { $queryRaw: queryRaw } as unknown as Pick<PrismaClient, "$queryRaw">;

    const result = await resolveNextArtifactVersion(prisma, params);

    expect(result).toEqual({ rootArtifactId: null, version: 1 });
    const sql = queryRaw.mock.calls[0]?.[0] as { strings: string[]; values: unknown[] };
    const text = sql.strings.join(" ");
    expect(text).toContain('lower("name") = lower(');
    expect(text).toContain('"groupId" IS NULL');
    expect(text).not.toMatch(/ilike/i);
    expect(sql.values).toEqual(expect.arrayContaining(["space-1", "bot-1", "Q3 Content Calendar"]));
  });

  it("versions off the root when the only prior match is itself the root", async () => {
    const queryRaw = vi.fn().mockResolvedValue([
      {
        id: "artifact-root",
        rootArtifactId: null,
        version: 1,
      },
    ]);
    const prisma = { $queryRaw: queryRaw } as unknown as Pick<PrismaClient, "$queryRaw">;

    const result = await resolveNextArtifactVersion(prisma, params);

    expect(result).toEqual({ rootArtifactId: "artifact-root", version: 2 });
  });

  it("keeps pointing at the same root for a later version, not the previous version's own id", async () => {
    const queryRaw = vi.fn().mockResolvedValue([
      {
        id: "artifact-v2",
        rootArtifactId: "artifact-root",
        version: 2,
      },
    ]);
    const prisma = { $queryRaw: queryRaw } as unknown as Pick<PrismaClient, "$queryRaw">;

    const result = await resolveNextArtifactVersion(prisma, params);

    expect(result).toEqual({ rootArtifactId: "artifact-root", version: 3 });
  });

  it("looks up the name as a row stores it, with a NUL byte replaced and a directional control dropped", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const prisma = { $queryRaw: queryRaw } as unknown as Pick<PrismaClient, "$queryRaw">;

    await resolveNextArtifactVersion(prisma, {
      ...params,
      name: "Q3\u0000 Content\u202E Calendar\u202C",
    });

    const sql = queryRaw.mock.calls[0]?.[0] as { values: unknown[] };
    expect(sql.values).toContain("Q3\uFFFD Content Calendar");
  });

  it("matches by name case-insensitively and scopes to the group when given one", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const prisma = { $queryRaw: queryRaw } as unknown as Pick<PrismaClient, "$queryRaw">;

    await resolveNextArtifactVersion(prisma, { ...params, groupId: "group-1" });

    const sql = queryRaw.mock.calls[0]?.[0] as { strings: string[]; values: unknown[] };
    expect(sql.strings.join(" ")).toContain('"groupId" =');
    expect(sql.values).toContain("group-1");
  });
});

function versioningClient(findPrevious: (...args: unknown[]) => unknown) {
  const order: string[] = [];
  const queryRaw = vi
    .fn()
    .mockImplementation(
      async (sql: TemplateStringsArray | { strings: readonly string[]; values: unknown[] }) => {
        if (("strings" in sql ? sql.strings : sql).join(" ").includes("pg_advisory_xact_lock")) {
          order.push("lock");
          return [{ lock: "1" }];
        }
        order.push("read");
        const row = await findPrevious(sql);
        return row ? [row] : [];
      },
    );
  const tx = { $queryRaw: queryRaw };
  const transaction = vi.fn(async (run: (client: typeof tx) => Promise<unknown>) => run(tx));
  return {
    prisma: { $transaction: transaction } as unknown as Pick<PrismaClient, "$transaction">,
    order,
    queryRaw,
    transaction,
    tx,
  };
}

describe("withResolvedArtifactVersion", () => {
  it("locks the name with the database case fold, then resolves and writes inside that transaction", async () => {
    const findPrevious = vi.fn().mockResolvedValue(null);
    const client = versioningClient(findPrevious);
    const attempt = vi.fn().mockImplementation(async () => {
      client.order.push("write");
      return "created-row";
    });

    const result = await withResolvedArtifactVersion(client.prisma, params, attempt);

    expect(result).toBe("created-row");
    expect(client.order).toEqual(["lock", "read", "write"]);
    expect(attempt).toHaveBeenCalledWith(client.tx, { rootArtifactId: null, version: 1 });
    const [lockStrings, ...lockValues] = client.queryRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const lockText = lockStrings.join(" ");
    expect(lockText).toContain("pg_advisory_xact_lock");
    expect(lockText).toContain("|| lower(");
    expect(lockValues).toEqual([
      ["space-1", "bot-1", "", ""].join("\u001f"),
      "Q3 Content Calendar",
    ]);
  });

  it("locks by the name as a row stores it, so either spelling shares one lock", async () => {
    const client = versioningClient(vi.fn().mockResolvedValue(null));
    const attempt = vi.fn().mockResolvedValue("row");
    const lockValues = async (name: string) => {
      const before = client.queryRaw.mock.calls.length;
      await withResolvedArtifactVersion(client.prisma, { ...params, name }, attempt);
      return client.queryRaw.mock.calls[before]?.slice(1);
    };

    const repaired = await lockValues("Q3\u0000 Content\u202E Calendar\u202C");
    const stored = await lockValues("Q3\uFFFD Content Calendar");

    expect(repaired).toEqual(stored);
    expect(repaired).toEqual([
      ["space-1", "bot-1", "", ""].join("\u001f"),
      "Q3\uFFFD Content Calendar",
    ]);
  });

  it("re-resolves and retries on a version-uniqueness conflict, seeing the winner's row", async () => {
    const findPrevious = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "artifact-root", rootArtifactId: null, version: 1 });
    const client = versioningClient(findPrevious);
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(versionConflict())
      .mockResolvedValueOnce("row-v2");

    const result = await withResolvedArtifactVersion(client.prisma, params, attempt);

    expect(result).toBe("row-v2");
    expect(findPrevious).toHaveBeenCalledTimes(2);
    expect(client.transaction).toHaveBeenCalledTimes(2);
    expect(attempt).toHaveBeenNthCalledWith(1, client.tx, { rootArtifactId: null, version: 1 });
    expect(attempt).toHaveBeenNthCalledWith(2, client.tx, {
      rootArtifactId: "artifact-root",
      version: 2,
    });
  });

  it("propagates a non-conflict error without retrying", async () => {
    const findPrevious = vi.fn().mockResolvedValue(null);
    const client = versioningClient(findPrevious);
    const boom = new Error("storage put failed");
    const attempt = vi.fn().mockRejectedValue(boom);

    await expect(withResolvedArtifactVersion(client.prisma, params, attempt)).rejects.toBe(boom);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(client.transaction).toHaveBeenCalledTimes(1);
  });

  it("gives up after exhausting its retry budget on persistent conflicts", async () => {
    const findPrevious = vi.fn().mockResolvedValue(null);
    const client = versioningClient(findPrevious);
    const attempt = vi.fn().mockRejectedValue(versionConflict());

    await expect(withResolvedArtifactVersion(client.prisma, params, attempt)).rejects.toThrow(
      "Unique constraint failed",
    );
    expect(attempt).toHaveBeenCalledTimes(5);
  });
});

describe("listed artifacts", () => {
  it("leave out a reply's kept screenshots and MCP app documents", () => {
    for (const hidden of ["image/png;profile=step-screenshot", "text/html;profile=mcp-app"])
      expect(LISTED_ARTIFACT.mimeType.notIn).toContain(hidden);
    expect(LISTED_ARTIFACT.mimeType.notIn).not.toContain("image/png");
  });
});
