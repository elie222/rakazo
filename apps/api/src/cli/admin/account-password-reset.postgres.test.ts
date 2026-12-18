import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { verifyPassword } from "@rakazo/auth";
import { asSystem, bootstrapUserSpace, createDb } from "@rakazo/db";
import { describe, expect, it } from "vitest";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const dbTests = databaseUrl ? describe : describe.skip;

function runCli(
  args: readonly string[],
  input?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "apps/api/src/cli/admin.ts", ...args],
      { env: { ...process.env } },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

dbTests("operator account password reset", () => {
  it("upserts credential, revokes sessions and page apps, records events, and validates input", async () => {
    const db = createDb(databaseUrl!);
    const prisma = asSystem(db.prisma);
    const id = randomUUID();
    const email = `${id}@example.test`;
    const firstPassword = "operator-reset-password-1";

    try {
      await prisma.user.create({ data: { id, email, name: "Fixture" } });
      const { spaceId } = await bootstrapUserSpace(prisma, { id });
      const { organizationId } = await prisma.space.findUniqueOrThrow({ where: { id: spaceId } });
      const page = await prisma.page.create({
        data: {
          id: randomUUID(),
          spaceId,
          title: "Fixture Page",
          userId: id,
        },
      });
      await prisma.pageApp.create({
        data: {
          id: randomUUID(),
          pageId: page.id,
          userId: id,
          spaceId,
          tokenHash: randomUUID(),
        },
      });
      await prisma.session.create({
        data: {
          id: randomUUID(),
          userId: id,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });

      // Non-TTY without --stdin or --generate fails cleanly.
      const nonTty = await runCli(["account", "password-reset", email]);
      expect(nonTty.code).toBe(1);
      expect(nonTty.stderr).toContain("--stdin or --generate");

      // Too-short password fails cleanly without modifying sessions or creating credential rows.
      const tooShort = await runCli(["account", "password-reset", email, "--stdin"], "short\n");
      expect(tooShort.code).toBe(1);
      expect(tooShort.stderr).toContain("at least 8 characters");
      expect(await prisma.session.count({ where: { userId: id } })).toBe(1);
      expect(await prisma.account.count({ where: { userId: id, providerId: "credential" } })).toBe(
        0,
      );

      // --stdin by email (case-insensitive) creates the credential row and revokes sessions + page apps.
      const viaStdin = await runCli(
        ["account", "password-reset", email.toUpperCase(), "--stdin", "--json"],
        `${firstPassword}\n`,
      );
      expect(viaStdin.code).toBe(0);
      expect(viaStdin.stdout).not.toContain(firstPassword);
      expect(JSON.parse(viaStdin.stdout)).toEqual({
        userId: id,
        email,
        sessionsRevoked: 1,
      });

      const createdAccount = await prisma.account.findFirstOrThrow({
        where: { userId: id, providerId: "credential" },
      });
      expect(createdAccount.accountId).toBe(id);
      expect(
        await verifyPassword({ hash: createdAccount.password!, password: firstPassword }),
      ).toBe(true);
      expect(await prisma.session.count({ where: { userId: id } })).toBe(0);
      expect(await prisma.pageApp.count({ where: { userId: id } })).toBe(0);

      // --generate by userId updates the existing credential row in place (no duplicate).
      await prisma.session.create({
        data: {
          id: randomUUID(),
          userId: id,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const viaGenerate = await runCli(["account", "password-reset", id, "--generate", "--json"]);
      expect(viaGenerate.code).toBe(0);
      const generatedJson = JSON.parse(viaGenerate.stdout) as {
        userId: string;
        email: string;
        password: string;
        sessionsRevoked: number;
      };
      expect(generatedJson).toMatchObject({ userId: id, email, sessionsRevoked: 1 });
      expect(generatedJson.password.length).toBeGreaterThanOrEqual(16);

      const accounts = await prisma.account.findMany({
        where: { userId: id, providerId: "credential" },
      });
      expect(accounts).toHaveLength(1);
      expect(
        await verifyPassword({ hash: accounts[0]!.password!, password: generatedJson.password }),
      ).toBe(true);
      expect(await prisma.session.count({ where: { userId: id } })).toBe(0);

      expect(
        await prisma.securityEvent.findMany({
          where: { userId: id, type: "auth.password.changed" },
        }),
      ).toMatchObject([
        { type: "auth.password.changed", metadata: { by: "operator", via: "admin-cli" } },
        { type: "auth.password.changed", metadata: { by: "operator", via: "admin-cli" } },
      ]);
      expect(
        await prisma.auditEvent.findMany({
          where: { organizationId, action: "auth.password.changed", targetId: id },
        }),
      ).toMatchObject([
        { action: "auth.password.changed", actorType: "system", actorLabel: "operator" },
        { action: "auth.password.changed", actorType: "system", actorLabel: "operator" },
      ]);
    } finally {
      await prisma.auditEvent.deleteMany({ where: { targetType: "user", targetId: id } });
      await prisma.securityEvent.deleteMany({ where: { userId: id } });
      await prisma.organization.deleteMany({
        where: { members: { some: { userId: id } } },
      });
      await prisma.user.deleteMany({ where: { id } });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  }, 60_000);
});
