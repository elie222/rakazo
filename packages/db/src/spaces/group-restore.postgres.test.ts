import { randomUUID } from "node:crypto";
import { ClientError } from "@rakazo/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createRepos } from "../bots/bot-repository.js";
import { restoreArchivedBot } from "../bots/bot-restore.js";
import { ComputerLimitError } from "../computers/computers.js";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem, runAsTenant } from "../database/row-security.js";
import { IsolationError } from "../database/scope.js";
import { provisionMessagingIdentity } from "../messaging/messaging.js";
import { createGroupRepos } from "./groups.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("archived groups and their bots (PostgreSQL)", () => {
  const provider = "sendblue";
  const stamp = String(Date.now()).slice(-7);
  const address = `+1557${stamp}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let owner: { userId: string; spaceId: string };
  let actor: { userId: string; spaceId: string; email: string; isDeploymentOwner: boolean };
  let computers = 0;
  const members: string[] = [];

  /** A bot on a computer of its own, so each live one counts toward the computer quota. */
  async function bot(name: string) {
    const created = await createRepos(prisma).createBot(actor, {
      name,
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    computers += 1;
    const system = asSystem(prisma);
    const computer = await system.computer.create({
      data: {
        spaceId: owner.spaceId,
        userId: owner.userId,
        scope: "dedicated",
        scopeKey: `group-restore-${stamp}-${computers}`,
        homeKey: `group-restore-home-${stamp}-${computers}`,
        kind: "fake",
      },
    });
    await system.bot.update({ where: { id: created.id }, data: { computerId: computer.id } });
    return created;
  }

  const archive = (botIds: string[]) =>
    asSystem(prisma).bot.updateMany({
      where: { id: { in: botIds } },
      data: { archivedAt: new Date() },
    });
  const archivedAt = async (botIds: string[]) =>
    (
      await asSystem(prisma).bot.findMany({
        where: { id: { in: botIds } },
        orderBy: { name: "asc" },
      })
    ).map((row) => row.archivedAt !== null);

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    owner = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider, address }),
    );
    actor = { ...owner, email: "groups@example.test", isDeploymentOwner: false };
  });

  afterEach(() => {
    delete process.env.SANDBOX_MAX_COMPUTERS_PER_USER;
  });

  afterAll(async () => {
    if (prisma) {
      const system = asSystem(prisma, "test fixture cleanup");
      await system.messagingIdentity.deleteMany({ where: { provider, address } });
      if (owner) {
        await system.chatGroup.deleteMany({ where: { spaceId: owner.spaceId } });
        await system.bot.deleteMany({ where: { spaceId: owner.spaceId } });
        await system.organization.deleteMany({ where: { id: owner.spaceId } });
        await system.user.deleteMany({ where: { id: { in: [owner.userId, ...members] } } });
      }
    }
    await close?.();
  });

  // Group calls run as the owner, as the API router runs them; fixtures and checks run as system.
  it("lists a group its archived bots hid, and restoring it brings the bots and the group back", () =>
    runAsTenant(owner, async () => {
      const groups = createGroupRepos(prisma);
      const [ada, ben] = [await bot("Ada"), await bot("Ben")];
      const crew = await groups.createGroup(actor, { name: "Crew", botIds: [ada.id, ben.id] });

      await archive([ben.id]);
      expect((await groups.listGroups(actor)).map((group) => group.id)).not.toContain(crew.id);
      const hidden = (await groups.listGroups(actor, { archived: true })).find(
        (group) => group.id === crew.id,
      );
      expect(hidden?.members.map((member) => member.name)).toEqual(["Ada", "Ben"]);

      await groups.archiveGroup(actor, crew.id);
      await archive([ada.id]);
      expect(
        (await groups.listGroups(actor, { archived: true })).map((group) => group.id),
      ).toContain(crew.id);

      await groups.restoreGroup(actor, crew.id);
      expect(await archivedAt([ada.id, ben.id])).toEqual([false, false]);
      expect((await groups.listGroups(actor)).map((group) => group.id)).toContain(crew.id);
      expect(
        (await groups.listGroups(actor, { archived: true })).map((group) => group.id),
      ).not.toContain(crew.id);
      await expect(groups.getGroup(actor, crew.id)).resolves.toMatchObject({ archivedAt: null });
    }));

  it("restores nothing when one of the group's bots doesn't fit the computer quota", () =>
    runAsTenant(owner, async () => {
      const groups = createGroupRepos(prisma);
      await asSystem(prisma).bot.updateMany({
        where: { spaceId: owner.spaceId },
        data: { archivedAt: new Date() },
      });
      const live = await bot("Cy");
      const [dee, eve] = [await bot("Dee"), await bot("Eve")];
      const pair = await groups.createGroup(actor, { name: "Pair", botIds: [dee.id, eve.id] });
      await groups.archiveGroup(actor, pair.id);
      await archive([dee.id, eve.id]);
      // Cy uses one computer; Dee would take the second and Eve has no room left.
      process.env.SANDBOX_MAX_COMPUTERS_PER_USER = "2";

      await expect(groups.restoreGroup(actor, pair.id)).rejects.toBeInstanceOf(ComputerLimitError);
      expect(await archivedAt([dee.id, eve.id])).toEqual([true, true]);
      expect(
        (await asSystem(prisma).chatGroup.findUniqueOrThrow({ where: { id: pair.id } })).archivedAt,
      ).not.toBeNull();
      expect(await archivedAt([live.id])).toEqual([false]);

      process.env.SANDBOX_MAX_COMPUTERS_PER_USER = "3";
      await groups.restoreGroup(actor, pair.id);
      expect(await archivedAt([dee.id, eve.id])).toEqual([false, false]);
    }));

  const shareWith = (botIds: string[], access: "space" | "selected") =>
    asSystem(prisma).bot.updateMany({ where: { id: { in: botIds } }, data: { access } });
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error: unknown) => (error instanceof ClientError ? error.code : error),
    );

  it("restores a group only while all its bots are shared with the same people", () =>
    runAsTenant(owner, async () => {
      const groups = createGroupRepos(prisma);
      const [fay, gus] = [await bot("Fay"), await bot("Gus")];
      const duo = await groups.createGroup(actor, { name: "Duo", botIds: [fay.id, gus.id] });
      await groups.archiveGroup(actor, duo.id);
      await shareWith([gus.id], "selected");

      expect(await refusal(groups.restoreGroup(actor, duo.id))).toBe("CONFLICT");
      expect(
        (await asSystem(prisma).chatGroup.findUniqueOrThrow({ where: { id: duo.id } })).archivedAt,
      ).not.toBeNull();

      await shareWith([fay.id], "selected");
      await groups.restoreGroup(actor, duo.id);
      await expect(groups.getGroup(actor, duo.id)).resolves.toMatchObject({ archivedAt: null });
    }));

  it("restores a bot into an active group only while it matches the group's other active bots", () =>
    runAsTenant(owner, async () => {
      const groups = createGroupRepos(prisma);
      const [hal, ivy, jay] = [await bot("Hal"), await bot("Ivy"), await bot("Jay")];
      await groups.createGroup(actor, { name: "Trio", botIds: [hal.id, ivy.id, jay.id] });
      // Jay stays archived and shared with the whole Space, so it never blocks Ivy.
      await archive([ivy.id, jay.id]);
      await shareWith([ivy.id], "selected");
      const archivedIvy = await asSystem(prisma).bot.findUniqueOrThrow({
        where: { id: ivy.id },
        select: { id: true, name: true, computer: { select: { id: true, userId: true } } },
      });

      expect(await refusal(restoreArchivedBot(prisma, actor, archivedIvy))).toBe("CONFLICT");
      expect(await archivedAt([ivy.id])).toEqual([true]);

      await shareWith([hal.id], "selected");
      await restoreArchivedBot(prisma, actor, archivedIvy);
      expect(await archivedAt([hal.id, ivy.id])).toEqual([false, false]);
    }));

  /** Another person in the owner's Space, who sees only what is shared with the whole Space. */
  async function member() {
    const system = asSystem(prisma);
    const userId = `group-restore-member-${stamp}-${members.length}`;
    members.push(userId);
    const { organizationId } = await system.space.findUniqueOrThrow({
      where: { id: owner.spaceId },
      select: { organizationId: true },
    });
    await system.user.create({
      data: { id: userId, name: userId, email: `${userId}@example.test`, emailVerified: false },
    });
    await system.member.create({
      data: { id: randomUUID(), organizationId, userId, role: "member", createdAt: new Date() },
    });
    // Joining the organization already adds the person to its Spaces.
    await system.spaceMember.findFirstOrThrow({ where: { spaceId: owner.spaceId, userId } });
    return {
      userId,
      spaceId: owner.spaceId,
      email: `${userId}@example.test`,
      isDeploymentOwner: false,
    };
  }

  /**
   * A client whose transactions let `change` commit from another connection at their first read
   * of group members, as a sharing save landing after the restore's first check would.
   */
  function changingAtFirstMemberRead(change: () => Promise<unknown>): PrismaClient {
    let pending = true;
    const bound = (target: object, key: string | symbol) => {
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    };
    return new Proxy(prisma, {
      get(target, key) {
        if (key !== "$transaction") return bound(target, key);
        return (work: (tx: PrismaClient) => Promise<unknown>, options?: object) =>
          target.$transaction(
            (tx) =>
              work(
                new Proxy(tx, {
                  get(inner, name) {
                    if (name !== "chatGroupMember") return bound(inner, name);
                    return {
                      findMany: async (
                        args: Parameters<typeof inner.chatGroupMember.findMany>[0],
                      ) => {
                        if (pending) {
                          pending = false;
                          await change();
                        }
                        return inner.chatGroupMember.findMany(args);
                      },
                    };
                  },
                }) as unknown as PrismaClient,
              ),
            options,
          );
      },
    });
  }

  it("restores no bot the person stopped being able to see while the restore waited", () =>
    runAsTenant(owner, async () => {
      const kim = await member();
      const lux = await bot("Lux");
      await archive([lux.id]);
      const archivedLux = await asSystem(prisma).bot.findUniqueOrThrow({
        where: { id: lux.id },
        select: { id: true, name: true, computer: { select: { id: true, userId: true } } },
      });
      const raced = changingAtFirstMemberRead(() => shareWith([lux.id], "selected"));

      await expect(restoreArchivedBot(raced, kim, archivedLux)).rejects.toBeInstanceOf(
        IsolationError,
      );
      expect(await archivedAt([lux.id])).toEqual([true]);
    }));

  it("restores no group the person stopped being able to see while the restore waited", () =>
    runAsTenant(owner, async () => {
      const kim = await member();
      const groups = createGroupRepos(prisma);
      const [max, ned] = [await bot("Max"), await bot("Ned")];
      const pair = await groups.createGroup(actor, { name: "Late pair", botIds: [max.id, ned.id] });
      await groups.archiveGroup(actor, pair.id);
      await archive([max.id, ned.id]);
      // Both bots narrow together, so they still match each other but no longer show to Kim.
      const raced = changingAtFirstMemberRead(() => shareWith([max.id, ned.id], "selected"));

      await expect(createGroupRepos(raced).restoreGroup(kim, pair.id)).rejects.toBeInstanceOf(
        IsolationError,
      );
      expect(await archivedAt([max.id, ned.id])).toEqual([true, true]);
      expect(
        (await asSystem(prisma).chatGroup.findUniqueOrThrow({ where: { id: pair.id } })).archivedAt,
      ).not.toBeNull();
    }));
});
