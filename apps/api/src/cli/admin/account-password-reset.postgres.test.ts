import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { verifyPassword } from "@rakazo/auth";
import { ClientError } from "@rakazo/core";
import {
  asSystem,
  bootstrapUserSpace,
  createDb,
  installAuditEventStore,
  installSecurityEventStore,
  runAsSystem,
} from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { loadEnv } from "../../env.js";
import type { PasswordResetIO } from "./account-password-reset.js";
import type { AdminContext } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";
import { ADMIN_USAGE, formatAdminResult, parseAdminArgs } from "./commands.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const dbTests = databaseUrl ? describe : describe.skip;

function createStdinIO(input?: string): PasswordResetIO {
  const emitter = new EventEmitter();
  const stdin = Object.assign(emitter, {
    isTTY: false,
    isRaw: false,
    setRawMode: undefined,
    resume: () => stdin,
    pause: () => stdin,
    async *[Symbol.asyncIterator]() {
      if (input !== undefined && input.length > 0) yield Buffer.from(input, "utf8");
    },
  });
  return {
    stdin: stdin as unknown as PasswordResetIO["stdin"],
    stderr: { write: () => true },
  };
}

dbTests("operator account password reset", () => {
  it("upserts credential, revokes sessions and page apps, records events, and validates input", async () => {
    const db = createDb(databaseUrl!);
    const prisma = asSystem(db.prisma);
    installSecurityEventStore(db.prisma);
    installAuditEventStore(db.prisma);
    const env = loadEnv(process.env);
    const id = randomUUID();
    const email = `${id}@example.test`;
    const firstPassword = "operator-reset-password-1";

    async function runCli(
      args: readonly string[],
      input?: string,
    ): Promise<{ code: number; stdout: string; stderr: string }> {
      const invocation = parseAdminArgs(args);
      if (!invocation) return { code: 2, stdout: "", stderr: ADMIN_USAGE };
      try {
        const result = await runAsSystem("run an operator admin command", () =>
          invocation.run({
            prisma: db.prisma,
            env,
            pool: db.pool,
            apiUrl: env.apiUrl,
            inboundOrigin: env.publishedInboundOrigin,
            signal: new AbortController().signal,
            io: createStdinIO(input),
          } as unknown as AdminContext),
        );
        return { code: 0, stdout: formatAdminResult(result, invocation.json), stderr: "" };
      } catch (error) {
        if (!(error instanceof AdminCommandError || error instanceof ClientError)) throw error;
        return { code: 1, stdout: "", stderr: `${error.message}\n` };
      }
    }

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
      installAuditEventStore(undefined);
      installSecurityEventStore(undefined);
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
