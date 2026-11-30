import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { deviceInvocationExpiryJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, bootstrapUserSpace, createDb, runAsTenant } from "@rakazo/db";
import { describe, expect, it } from "vitest";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const dbTests = databaseUrl ? describe : describe.skip;
const run = promisify(execFile);

async function seedInvocation(
  prisma: PrismaClient,
  userId: string,
  spaceId: string,
  deviceId: string,
) {
  return prisma.$transaction(async (tx) => {
    const { id: botId } = await tx.bot.create({
      data: { userId, spaceId, name: "Fixture", color: "blue" },
    });
    const { id: threadId } = await tx.thread.create({ data: { userId, spaceId, botId } });
    const scope = { userId, spaceId, botId, threadId };
    const { id: taskId } = await tx.task.create({
      data: { ...scope, prompt: "Fixture", status: "running" },
    });
    const { id: runId } = await tx.run.create({
      data: { ...scope, taskId, status: "running", trigger: "user" },
    });
    const action = "android.app_usage.today";
    const packageName = "org.example.usage";
    const { id: effectId } = await tx.externalEffect.create({
      data: {
        runId,
        spaceId,
        kind: action,
        status: "approved",
        idempotencyKey: randomUUID(),
        request: { deviceId, action, version: 1, input: { packageName } },
      },
    });
    const binding = { effectId, runId, spaceId, userId, deviceId };
    const deadline = new Date(Date.now() + 60 * 60_000);
    const { id } = await tx.deviceInvocation.create({
      data: { ...binding, action, actionVersion: 1, packageName, deadline },
    });
    await tx.externalEffect.update({
      where: { id: effectId, status: "approved" },
      data: { status: "executing" },
    });
    return {
      binding: { id, ...binding },
      jobKey: deviceInvocationExpiryJob(id, deadline).replaceKey!,
    };
  });
}

dbTests("operator account deletion", () => {
  it("deletes the confirmed account and its personal invocation while preserving the shared run's original binding", async () => {
    const db = createDb(databaseUrl!);
    const prisma = asSystem(db.prisma);
    const id = randomUUID();
    const teammate = randomUUID();
    const email = `${id}@example.test`;
    const jobKeys: string[] = [];
    const cli = (...args: string[]) =>
      run(process.execPath, ["--import", "tsx", "apps/api/src/cli/admin.ts", ...args], {
        env: { ...process.env, WAKEUP_DRIVER: "graphile" },
      });

    try {
      await prisma.user.create({ data: { id, email, name: "Fixture" } });
      const { spaceId } = await bootstrapUserSpace(prisma, { id });
      await prisma.session.create({
        data: { id, userId: id, token: id, expiresAt: new Date(Date.now() + 60_000) },
      });
      await prisma.account.create({
        data: { id, accountId: id, providerId: "credential", userId: id },
      });

      const { organizationId } = await prisma.space.findUniqueOrThrow({ where: { id: spaceId } });
      await prisma.user.create({
        data: { id: teammate, email: `${teammate}@example.test`, name: "Teammate" },
      });
      await prisma.member.create({
        data: {
          id: teammate,
          organizationId,
          userId: teammate,
          role: "member",
          createdAt: new Date(),
        },
      });
      await expect(cli("account", "delete", email, "--confirm")).rejects.toMatchObject({
        code: 1,
        stderr: "Remove the other members of your organization before deleting your account\n",
      });
      expect(await prisma.user.count({ where: { id } })).toBe(1);
      await prisma.member.delete({ where: { id: teammate } });
      const team = await bootstrapUserSpace(prisma, { id: teammate });
      const surviving = await prisma.space.findUniqueOrThrow({ where: { id: team.spaceId } });
      await prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: surviving.organizationId,
          userId: id,
          role: "member",
          createdAt: new Date(),
        },
      });

      const preview = await cli("account", "delete", email.toUpperCase(), "--json");
      expect(JSON.parse(preview.stdout)).toEqual({ userId: id, deleted: false });
      expect(await prisma.session.count({ where: { id } })).toBe(1);
      expect(await prisma.securityEvent.count({ where: { userId: id } })).toBe(0);

      const { id: deviceId } = await prisma.userDevice.create({
        data: { userId: id, name: "Fixture device", platform: "android", tokenHash: randomUUID() },
      });
      const personal = await seedInvocation(prisma, id, spaceId, deviceId);
      jobKeys.push(personal.jobKey);
      const shared = await seedInvocation(prisma, id, team.spaceId, deviceId);
      jobKeys.push(shared.jobKey);
      expect(
        await runAsTenant({ userId: id, spaceId: team.spaceId }, () =>
          db.prisma.deviceInvocation.findUnique({ where: { id: shared.binding.id } }),
        ),
      ).toMatchObject(shared.binding);

      const confirmed = await cli("account", "delete", email, "--confirm", "--json");
      expect(JSON.parse(confirmed.stdout)).toEqual({ userId: id, deleted: true });
      expect(await prisma.user.count({ where: { id } })).toBe(0);
      expect(await prisma.session.count({ where: { id } })).toBe(0);
      expect(await prisma.account.count({ where: { id } })).toBe(0);
      expect(await prisma.space.count({ where: { id: spaceId } })).toBe(0);
      expect(await prisma.userDevice.findUnique({ where: { id: deviceId } })).toBeNull();
      expect(
        await prisma.externalEffect.findUnique({ where: { id: personal.binding.effectId } }),
      ).toBeNull();
      expect(
        await prisma.deviceInvocation.findUnique({ where: { id: personal.binding.id } }),
      ).toBeNull();
      expect(
        await prisma.externalEffect.findUniqueOrThrow({
          where: { id: shared.binding.effectId },
          select: {
            run: { select: { id: true, userId: true, bot: { select: { userId: true } } } },
          },
        }),
      ).toEqual({ run: { id: shared.binding.runId, userId: id, bot: { userId: teammate } } });
      expect(
        await prisma.deviceInvocation.findUnique({ where: { id: shared.binding.id } }),
      ).toMatchObject(shared.binding);
      expect(
        await runAsTenant({ userId: teammate, spaceId: team.spaceId }, () =>
          db.prisma.deviceInvocation.findUnique({ where: { id: shared.binding.id } }),
        ),
      ).toBeNull();
      expect(
        await prisma.securityEvent.findMany({
          where: { userId: id },
          orderBy: { createdAt: "asc" },
        }),
      ).toMatchObject([
        { type: "auth.account.delete_requested", metadata: { by: "operator" } },
        { type: "device.revoked", metadata: { deviceId, by: "session" } },
        { type: "auth.account.deleted", metadata: { by: "operator" } },
      ]);
      expect(
        await prisma.auditEvent.findMany({
          where: { organizationId: surviving.organizationId, targetId: id },
          orderBy: { createdAt: "asc" },
        }),
      ).toMatchObject([
        { action: "auth.account.delete_requested", actorType: "system", actorLabel: "operator" },
        { action: "auth.account.deleted", actorType: "system", actorLabel: "operator" },
      ]);
    } finally {
      for (const key of jobKeys)
        await prisma.$executeRaw`SELECT graphile_worker.remove_job(${key}::text)`;
      await prisma.auditEvent.deleteMany({
        where: {
          OR: [
            { targetType: "user", targetId: id },
            { actorId: id, action: "device.revoked" },
          ],
        },
      });
      await prisma.securityEvent.deleteMany({ where: { userId: id } });
      await prisma.organization.deleteMany({
        where: { members: { some: { userId: { in: [id, teammate] } } } },
      });
      await prisma.user.deleteMany({ where: { id: { in: [id, teammate] } } });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  }, 60_000);
});
