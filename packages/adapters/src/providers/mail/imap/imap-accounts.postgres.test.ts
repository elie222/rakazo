import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, bootstrapUserSpace, createDb, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EncryptedSecretStore } from "../../../secrets/secrets.js";
import {
  connectImapAccount,
  disconnectImapAccount,
  listImapAccounts,
  loadImapAccount,
} from "./imap-accounts.js";

const url = process.env.DATABASE_URL;
const postgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

postgres("IMAP account Vault lifecycle (PostgreSQL)", () => {
  const users: string[] = [];
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  const secrets = new EncryptedSecretStore("unit-test-only-key");

  beforeAll(() => {
    db = createDb(url!);
    system = asSystem(db.prisma);
  });
  afterAll(async () => {
    if (!db) return;
    await system.organization.deleteMany({
      where: { members: { some: { userId: { in: users } } } },
    });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });
  async function signup() {
    const userId = randomUUID();
    users.push(userId);
    await system.user.create({
      data: { id: userId, name: "Mail test", email: `${userId}@example.test`, emailVerified: true },
    });
    const { spaceId } = await bootstrapUserSpace(system, { id: userId });
    return { userId, spaceId };
  }
  it("stores one encrypted login per account; other members cannot read it; disconnect removes only that login", async () => {
    const actor = await signup(),
      other = await signup();
    const deps = { prisma: db.prisma, secrets };
    const input = {
      address: "me@example.test",
      host: "imap.example.test",
      username: "login@example.test",
      password: "fake-app-password",
    };
    const connect = () =>
      runAsTenant(actor, () => connectImapAccount(deps, actor, input, async () => {}));
    const account = await connect();
    expect(account).toEqual({
      id: expect.stringMatching(/^imap-/),
      address: input.address,
      host: input.host,
      smtpHost: null,
    });
    const second = await runAsTenant(actor, () =>
      connectImapAccount(deps, actor, { ...input, address: "second@example.test" }, async () => {}),
    );
    expect(await runAsTenant(actor, () => listImapAccounts(deps, actor))).toHaveLength(2);
    const row = await system.externalMailAccount.findUniqueOrThrow({
      where: { id: account.id },
      include: { credential: true },
    });
    expect(row.credential.policy).toBe("off");
    expect(row.credential.ciphertext).not.toContain(input.password);
    expect(await runAsTenant(actor, () => loadImapAccount(deps, actor, account.id))).toMatchObject({
      username: input.username,
      password: input.password,
    });
    expect(await runAsTenant(other, () => listImapAccounts(deps, other))).toEqual([]);
    const sameSpace = { userId: other.userId, spaceId: actor.spaceId };
    expect(await runAsTenant(sameSpace, () => listImapAccounts(deps, sameSpace))).toEqual([]);
    await expect(
      runAsTenant(other, () => loadImapAccount(deps, other, account.id)),
    ).rejects.toThrow("Mailbox not found");
    await expect(connect()).rejects.toThrow("already connected");
    await runAsTenant(actor, () => disconnectImapAccount(deps, actor, account.id));
    expect(await system.vaultCredential.findUnique({ where: { id: row.credentialId } })).toBeNull();
    expect(await runAsTenant(actor, () => listImapAccounts(deps, actor))).toEqual([second]);
  });
});
