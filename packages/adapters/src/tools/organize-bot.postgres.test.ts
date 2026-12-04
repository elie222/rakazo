import { randomBytes } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, bootstrapUserSpace, createDb, createRepos, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FLEET_AUDIENCE_REFUSAL } from "./fleet-audience.js";
import type { FleetDeps } from "./fleet-tools.js";
import { organizeBot } from "./fleet-tools.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("moving a bot or group into a section from a chat (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const users: string[] = [];
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let sequence = 0;

  async function signup(): Promise<Actor> {
    const userId = `organize-bot-${++sequence}-${suffix}`;
    users.push(userId);
    const email = `${userId}@rakazo.test`;
    await system.user.create({ data: { id: userId, name: userId, email, emailVerified: false } });
    const { spaceId } = await bootstrapUserSpace(system, { id: userId });
    return { userId, spaceId, email, isDeploymentOwner: false };
  }

  const bot = (actor: Actor, name: string) =>
    createRepos(prisma).createBot(actor, {
      name,
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });

  /** The chat's run, speaking as `speakerId` in its own chat. */
  async function runOf(actor: Actor, speakerId: string) {
    const thread = await system.thread.findUniqueOrThrow({ where: { botId: speakerId } });
    return {
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId: speakerId,
      groupId: null,
      threadId: thread.id,
      runId: `run-${suffix}`,
    };
  }

  /** Deps whose first transaction runs only after `change`, as a sharing save landing mid-call would. */
  function depsChangingFirst(change: () => Promise<unknown>) {
    let pending = true;
    const raced = new Proxy(prisma, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (key !== "$transaction") return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          if (pending) {
            pending = false;
            await change();
          }
          return (value as (...rest: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return {
      prisma: raced,
      events: { append: vi.fn(async () => ({ seq: 1 })), notify: vi.fn(async () => undefined) },
      jobs: { cancel: vi.fn() },
      runSecrets: [],
    } as unknown as FleetDeps & { runSecrets: string[] };
  }

  const narrow = (botIds: string[]) =>
    system.bot.updateMany({ where: { id: { in: botIds } }, data: { access: "selected" } });
  const sectionsIn = (spaceId: string) =>
    system.botSection.count({ where: { spaceId, name: "Research" } });

  beforeAll(() => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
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

  it("leaves a bot where it was, and adds no section, when its sharing changed mid-call", async () => {
    const ada = await signup();
    await runAsTenant(ada, async () => {
      const speaker = await bot(ada, "Speaker");
      const scout = await bot(ada, "Scout");
      const deps = depsChangingFirst(() => narrow([scout.id]));

      expect(
        await organizeBot(deps, await runOf(ada, speaker.id), {
          bot_id: scout.id,
          section: "Research",
        }),
      ).toEqual({ error: FLEET_AUDIENCE_REFUSAL });
      expect(await sectionsIn(ada.spaceId)).toBe(0);
      expect(
        (await system.bot.findUniqueOrThrow({ where: { id: scout.id } })).sectionId,
      ).toBeNull();
    });
  });

  it("leaves a group where it was, and adds no section, when its bots' sharing changed mid-call", async () => {
    const ada = await signup();
    await runAsTenant(ada, async () => {
      const speaker = await bot(ada, "Speaker");
      const [ann, ben] = [await bot(ada, "Ann"), await bot(ada, "Ben")];
      const crew = await system.chatGroup.create({
        data: {
          spaceId: ada.spaceId,
          userId: ada.userId,
          name: "Crew",
          members: { create: [{ botId: ann.id }, { botId: ben.id }] },
          thread: { create: { spaceId: ada.spaceId, userId: ada.userId } },
        },
      });
      const deps = depsChangingFirst(() => narrow([ann.id, ben.id]));

      expect(
        await organizeBot(deps, await runOf(ada, speaker.id), {
          group_id: crew.id,
          section: "Research",
        }),
      ).toEqual({ error: FLEET_AUDIENCE_REFUSAL });
      expect(await sectionsIn(ada.spaceId)).toBe(0);
      expect(
        (await system.chatGroup.findUniqueOrThrow({ where: { id: crew.id } })).sectionId,
      ).toBeNull();
    });
  });

  it("moves a bot into a new section when nothing changed", async () => {
    const ada = await signup();
    await runAsTenant(ada, async () => {
      const speaker = await bot(ada, "Speaker");
      const scout = await bot(ada, "Scout");
      const deps = depsChangingFirst(async () => undefined);

      expect(
        await organizeBot(deps, await runOf(ada, speaker.id), {
          bot_id: scout.id,
          section: "Research",
        }),
      ).toEqual({ ok: true });
      const section = await system.botSection.findFirstOrThrow({
        where: { spaceId: ada.spaceId, name: "Research" },
      });
      expect((await system.bot.findUniqueOrThrow({ where: { id: scout.id } })).sectionId).toBe(
        section.id,
      );
    });
  });
});
