import type { LocalComputerResources } from "@rakazo/contracts";
import { DEFAULT_LOCAL_COMPUTER_RESOURCES } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb, Prisma } from "../database/client.js";
import { asSystem, runAsTenant } from "../database/row-security.js";
import {
  assertLocalComputerMemoryAvailable,
  readLocalComputerResources,
} from "./local-resources.js";

// Needs DATABASE_URL as the runtime login and DATABASE_MIGRATION_URL as the owner, as
// `pnpm test:integration` provides after `pnpm db:migrate`.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl
    ? describe
    : describe.skip;

describePostgres("local computer resources (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const id = (name: string) => `local-resources-${name}-${suffix}`;
  const organizationId = id("org");
  const spaceA = id("space-a");
  const spaceB = id("space-b");
  const userA = id("user-a");
  const userB = id("user-b");
  const teamComputer = id("computer-team");
  const dedicatedComputer = id("computer-dedicated");
  const archivedComputer = id("computer-archived");
  const memberComputer = id("computer-member");
  const foreignComputer = id("computer-foreign");
  const dedicatedBot = id("bot-dedicated");
  const archivedBot = id("bot-archived");
  const privateBot = id("bot-private");
  const foreignBot = id("bot-foreign");
  const globalDefaults: LocalComputerResources = {
    memoryGb: 4,
    cpus: 4,
    screenTimeoutSeconds: 120,
    autoRecovery: false,
  };
  const dedicatedOverride: LocalComputerResources = {
    memoryGb: 8,
    cpus: 8,
    screenTimeoutSeconds: 60,
    autoRecovery: true,
  };
  const ignoredOverride: LocalComputerResources = {
    memoryGb: 6,
    cpus: 2,
    screenTimeoutSeconds: 15,
    autoRecovery: false,
  };
  const foreignOverride: LocalComputerResources = {
    memoryGb: 6,
    cpus: 4,
    screenTimeoutSeconds: 30,
    autoRecovery: true,
  };
  const inherited = {
    defaults: globalDefaults,
    override: null,
    effective: globalDefaults,
    configured: true,
  };
  const overridden = {
    defaults: globalDefaults,
    override: dedicatedOverride,
    effective: dedicatedOverride,
    configured: true,
  };
  const builtIn = {
    defaults: DEFAULT_LOCAL_COMPUTER_RESOURCES,
    override: null,
    effective: DEFAULT_LOCAL_COMPUTER_RESOURCES,
    configured: false,
  };
  const tenantA = { spaceId: spaceA, userId: userA };
  const tenantB = { spaceId: spaceB, userId: userB };
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let prisma: PrismaClient;
  let previousSettings: { localResources: Prisma.JsonValue | null } | null = null;

  const read = (
    tenant: typeof tenantA,
    computerId: string,
    scope: string,
    sizing?: Pick<LocalComputerResources, "memoryGb" | "cpus">,
  ) =>
    runAsTenant(tenant, () =>
      readLocalComputerResources(prisma, { id: computerId, scope }, sizing),
    );
  const computer = (
    name: string,
    spaceId: string,
    userId: string,
    scope: string,
    scopeKey: string,
  ) => ({
    id: id(`computer-${name}`),
    spaceId,
    userId,
    scope,
    scopeKey,
    homeKey: id(`home-${name}`),
    kind: "local-vm",
  });
  const bot = (
    name: string,
    spaceId: string,
    userId: string,
    computerId: string,
    localResources: LocalComputerResources,
    extra: { archivedAt?: Date; conversationMode?: string } = {},
  ) => ({
    id: id(`bot-${name}`),
    spaceId,
    userId,
    name,
    color: "#000000",
    computerId,
    localResources,
    ...extra,
  });

  const memoryFixtures = [
    teamComputer,
    dedicatedComputer,
    archivedComputer,
    memberComputer,
    foreignComputer,
  ];
  const setMemory = (
    computerId: string,
    state: string,
    localMemoryGb: number | null = null,
    kind = "local-vm",
    providerRef: string | null = null,
  ) =>
    system.computer.update({
      where: { id: computerId },
      data: { state, localMemoryGb, kind, providerRef },
    });
  const resetMemoryFixtures = () =>
    system.computer.updateMany({
      where: { id: { in: memoryFixtures } },
      data: { state: "stopped", localMemoryGb: null, kind: "local-vm", providerRef: null },
    });
  const assertMemory = (
    computerId: string,
    memoryGb: number,
    hostMemoryBytes: number,
    legacyMemoryGb?: number,
  ) =>
    runAsTenant(tenantA, () =>
      assertLocalComputerMemoryAvailable(prisma, {
        computerId,
        memoryGb,
        ...(legacyMemoryGb === undefined ? {} : { legacyMemoryGb }),
        localKinds: ["local-vm"],
        hostMemoryBytes,
      }),
    );
  const memoryRefusal = async (
    computerId: string,
    memoryGb: number,
    hostMemoryBytes: number,
    legacyMemoryGb?: number,
  ) => {
    try {
      await assertMemory(computerId, memoryGb, hostMemoryBytes, legacyMemoryGb);
    } catch (error) {
      expect(error).toBeInstanceOf(ClientError);
      return (error as ClientError).message;
    }
    throw new Error("Expected local computer memory refusal");
  };

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    system = asSystem(owner.prisma);
    prisma = app.prisma;
    previousSettings = await system.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { localResources: true },
    });
    await system.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", localResources: globalDefaults },
      update: { localResources: globalDefaults },
    });
    await system.organization.create({
      data: {
        id: organizationId,
        name: "Local resources",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await system.space.createMany({
      data: [
        { id: spaceA, organizationId, name: "A" },
        { id: spaceB, organizationId, name: "B" },
      ],
    });
    await system.user.createMany({
      data: [
        { id: userA, name: "A", email: `${userA}@rakazo.test`, emailVerified: true },
        { id: userB, name: "B", email: `${userB}@rakazo.test`, emailVerified: true },
      ],
    });
    await system.computer.createMany({
      data: [
        computer("team", spaceA, userA, "team", `team:${spaceA}:${userA}`),
        computer("dedicated", spaceA, userA, "dedicated", `bot:${dedicatedBot}`),
        computer("archived", spaceA, userA, "dedicated", `bot:${archivedBot}`),
        computer("member", spaceA, userA, "member", `member:${privateBot}:${userA}`),
        computer("foreign", spaceB, userB, "dedicated", `bot:${foreignBot}`),
      ],
    });
    await system.bot.createMany({
      data: [
        bot("team", spaceA, userA, teamComputer, ignoredOverride),
        bot("dedicated", spaceA, userA, dedicatedComputer, dedicatedOverride),
        bot("archived", spaceA, userA, archivedComputer, ignoredOverride, {
          archivedAt: new Date(),
        }),
        bot("private", spaceA, userA, teamComputer, ignoredOverride, {
          conversationMode: "private",
        }),
        bot("foreign", spaceB, userB, foreignComputer, foreignOverride),
      ],
    });
    await system.computer.update({
      where: { id: memberComputer },
      data: { memberBotId: privateBot },
    });
  });

  afterAll(async () => {
    if (!owner) return;
    await system.organization.deleteMany({ where: { id: organizationId } });
    await system.user.deleteMany({ where: { id: { in: [userA, userB] } } });
    if (previousSettings) {
      const value = previousSettings.localResources;
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: {
          localResources: value === null ? Prisma.DbNull : (value as Prisma.InputJsonValue),
        },
      });
    } else {
      await system.deploymentSettings.deleteMany({ where: { id: "default" } });
    }
    await owner.prisma.$disconnect();
    await owner.pool.end();
    await app.prisma.$disconnect();
    await app.pool.end();
  });

  it("gives Team and member computers the deployment defaults even after a private bot is shared", async () => {
    await expect(read(tenantA, teamComputer, "team")).resolves.toEqual(inherited);
    await expect(read(tenantA, memberComputer, "member")).resolves.toEqual(inherited);
    await system.bot.update({
      where: { id: privateBot },
      data: { conversationMode: "shared" },
    });
    try {
      await expect(read(tenantA, memberComputer, "member")).resolves.toEqual(inherited);
    } finally {
      await system.bot.update({
        where: { id: privateBot },
        data: { conversationMode: "private" },
      });
    }
  });

  it("applies only an active dedicated bot's override, within its own Space", async () => {
    await expect(read(tenantA, dedicatedComputer, "dedicated")).resolves.toEqual(overridden);
    await expect(read(tenantA, archivedComputer, "dedicated")).resolves.toEqual(inherited);
    await expect(read(tenantB, dedicatedComputer, "dedicated")).resolves.toEqual(inherited);
    await expect(read(tenantA, foreignComputer, "dedicated")).resolves.toEqual(inherited);
    await expect(read(tenantB, foreignComputer, "dedicated")).resolves.toEqual({
      defaults: globalDefaults,
      override: foreignOverride,
      effective: foreignOverride,
      configured: true,
    });
  });

  it("drops a bot's override once it moves from its own computer back to Team", async () => {
    await system.bot.update({
      where: { id: dedicatedBot },
      data: { computerId: teamComputer },
    });
    try {
      await expect(read(tenantA, dedicatedComputer, "dedicated")).resolves.toEqual(inherited);
      await expect(read(tenantA, teamComputer, "team")).resolves.toEqual(inherited);
    } finally {
      await system.bot.update({
        where: { id: dedicatedBot },
        data: { computerId: dedicatedComputer },
      });
    }
  });

  it("uses built-in defaults when deployment settings are missing or cleared", async () => {
    await system.deploymentSettings.deleteMany({ where: { id: "default" } });
    try {
      await expect(read(tenantA, teamComputer, "team")).resolves.toEqual(builtIn);
      await expect(read(tenantA, dedicatedComputer, "dedicated")).resolves.toEqual({
        defaults: DEFAULT_LOCAL_COMPUTER_RESOURCES,
        override: dedicatedOverride,
        effective: dedicatedOverride,
        configured: true,
      });
    } finally {
      await system.deploymentSettings.create({
        data: { id: "default", localResources: globalDefaults },
      });
    }
    await system.deploymentSettings.update({
      where: { id: "default" },
      data: { localResources: Prisma.DbNull },
    });
    try {
      await expect(read(tenantA, teamComputer, "team")).resolves.toEqual(builtIn);
    } finally {
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { localResources: globalDefaults },
      });
    }
  });

  it("uses provider sizing over built-in defaults when no stored resources are valid", async () => {
    const sizing = { memoryGb: 3, cpus: 3 };
    const envDefaults = { ...DEFAULT_LOCAL_COMPUTER_RESOURCES, ...sizing };
    await system.deploymentSettings.deleteMany({ where: { id: "default" } });
    await system.bot.update({
      where: { id: dedicatedBot },
      data: { localResources: Prisma.DbNull },
    });
    try {
      await expect(read(tenantA, dedicatedComputer, "dedicated", sizing)).resolves.toEqual({
        defaults: envDefaults,
        override: null,
        effective: envDefaults,
        configured: false,
      });
    } finally {
      await system.deploymentSettings.create({
        data: { id: "default", localResources: globalDefaults },
      });
      await system.bot.update({
        where: { id: dedicatedBot },
        data: { localResources: dedicatedOverride },
      });
    }
  });

  it("permits a non-preset size only when each field matches the provider sizing", async () => {
    const custom: LocalComputerResources = { ...globalDefaults, memoryGb: 3, cpus: 3 };
    const sizing = { memoryGb: 3, cpus: 3 };
    const store = async (value: LocalComputerResources) => {
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { localResources: value },
      });
      await system.bot.update({
        where: { id: dedicatedBot },
        data: { localResources: value },
      });
    };
    await store(custom);
    try {
      await expect(read(tenantA, dedicatedComputer, "dedicated", sizing)).resolves.toEqual({
        defaults: custom,
        override: custom,
        effective: custom,
        configured: true,
      });
      const mismatched = { memoryGb: 4, cpus: 4 };
      const fallback = { ...DEFAULT_LOCAL_COMPUTER_RESOURCES, ...mismatched };
      await expect(read(tenantA, dedicatedComputer, "dedicated", mismatched)).resolves.toEqual({
        defaults: fallback,
        override: null,
        effective: fallback,
        configured: false,
      });
      await expect(
        read(tenantA, dedicatedComputer, "dedicated", { memoryGb: 3, cpus: 4 }),
      ).resolves.toEqual({
        defaults: { ...DEFAULT_LOCAL_COMPUTER_RESOURCES, memoryGb: 3, cpus: 4 },
        override: null,
        effective: { ...DEFAULT_LOCAL_COMPUTER_RESOURCES, memoryGb: 3, cpus: 4 },
        configured: false,
      });
      await expect(read(tenantA, dedicatedComputer, "dedicated")).resolves.toEqual(builtIn);
    } finally {
      await store(globalDefaults);
      await system.bot.update({
        where: { id: dedicatedBot },
        data: { localResources: dedicatedOverride },
      });
    }
  });

  it("ignores malformed stored defaults and bot overrides", async () => {
    const setStored = async (
      table: "deployment_settings" | "bots",
      rowId: string,
      value: unknown,
    ) => {
      const json = JSON.stringify(value);
      if (table === "deployment_settings") {
        await system.$executeRaw`
          UPDATE "deployment_settings" SET "localResources" = ${json}::jsonb WHERE id = 'default'`;
      } else {
        await system.$executeRaw`
          UPDATE "bots" SET "localResources" = ${json}::jsonb WHERE id = ${rowId}`;
      }
    };
    const invalidValues: unknown[] = [
      "secret-value",
      [globalDefaults],
      { memoryGb: 4, cpus: 2, screenTimeoutSeconds: 30 },
      { ...dedicatedOverride, extra: true },
      { ...dedicatedOverride, memoryGb: 3 },
      { ...dedicatedOverride, cpus: 3 },
      { ...dedicatedOverride, screenTimeoutSeconds: 45 },
      { ...dedicatedOverride, autoRecovery: "yes" },
    ];
    try {
      for (const invalid of invalidValues) {
        await setStored("deployment_settings", "default", invalid);
        await setStored("bots", dedicatedBot, invalid);
        await expect(read(tenantA, dedicatedComputer, "dedicated")).resolves.toEqual({
          defaults: DEFAULT_LOCAL_COMPUTER_RESOURCES,
          override: null,
          effective: DEFAULT_LOCAL_COMPUTER_RESOURCES,
          configured: false,
        });
      }
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { localResources: globalDefaults },
      });
      await expect(read(tenantA, dedicatedComputer, "dedicated")).resolves.toEqual({
        defaults: globalDefaults,
        override: null,
        effective: globalDefaults,
        configured: true,
      });
    } finally {
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { localResources: globalDefaults },
      });
      await system.bot.update({
        where: { id: dedicatedBot },
        data: { localResources: dedicatedOverride },
      });
    }
  });

  it("counts other active local computers across Spaces and refuses without leaking ids", async () => {
    const host = 8 * 1024 ** 3;
    try {
      await setMemory(teamComputer, "running", 8);
      await setMemory(dedicatedComputer, "stopped", 8);
      await setMemory(archivedComputer, "suspended", 8);
      await setMemory(memberComputer, "running", 8, "docker");
      await setMemory(foreignComputer, "running", 8, "desktop");
      await assertMemory(teamComputer, 2, host);

      await setMemory(dedicatedComputer, "running", 2);
      await setMemory(archivedComputer, "suspending", 2);
      await setMemory(memberComputer, "stopped");
      // During a provider switch the claim reserves memory before activation updates the kind.
      await setMemory(foreignComputer, "booting", 2, "docker");
      const refusal = await memoryRefusal(teamComputer, 2, host);
      expect(refusal).not.toContain(suffix);
      // Reset claims the interrupted boot before the local provider cleans up its orphan.
      await setMemory(foreignComputer, "suspending", 2, "docker");
      await memoryRefusal(teamComputer, 2, host);
    } finally {
      await resetMemoryFixtures();
    }
  });

  it.each(["error", "quarantined"])(
    "charges retained local memory in %s until cleanup",
    async (state) => {
      const host = 8 * 1024 ** 3;
      try {
        await resetMemoryFixtures();
        await setMemory(foreignComputer, state, 6, "local-vm", "vm-retained");
        await memoryRefusal(teamComputer, 2, host);
        await setMemory(foreignComputer, "suspended", 6);
        await setMemory(dedicatedComputer, state, null, "local-vm", "vm-no-charge");
        await setMemory(memberComputer, state, null, "docker", "other-provider");
        await setMemory(archivedComputer, "stopped", 6, "local-vm", "vm-stopped");
        await assertMemory(teamComputer, 6, host);

        // A failed reclaim keeps its claim after a provider switch changed the row's kind.
        await setMemory(memberComputer, state, 8, "docker", "other-provider");
        await memoryRefusal(teamComputer, 2, host);
        await setMemory(memberComputer, state, null, "docker", "other-provider");
        await assertMemory(teamComputer, 6, host);
      } finally {
        await resetMemoryFixtures();
      }
    },
  );

  it("charges 2 GB for an active local computer with no memory snapshot", async () => {
    const host = 8 * 1024 ** 3;
    try {
      await resetMemoryFixtures();
      await setMemory(dedicatedComputer, "running");
      await setMemory(archivedComputer, "booting");
      await assertMemory(teamComputer, 2, host);
      await setMemory(foreignComputer, "suspending");
      await memoryRefusal(teamComputer, 2, host);
    } finally {
      await resetMemoryFixtures();
    }
  });

  it("charges the legacy memory for an active local computer with no memory snapshot", async () => {
    const host = 16 * 1024 ** 3;
    try {
      await resetMemoryFixtures();
      await setMemory(dedicatedComputer, "running");
      const refusal = await memoryRefusal(teamComputer, 8, host, 8);
      expect(refusal).not.toContain(suffix);
      await expect(assertMemory(teamComputer, 7, host, 8)).resolves.toBeUndefined();
      await memoryRefusal(teamComputer, 8, host, 7.5);
      await memoryRefusal(teamComputer, 7.5, host, 8);
    } finally {
      await resetMemoryFixtures();
    }
  });

  it("keeps an active reservation when settings lower its memory", async () => {
    const host = 8 * 1024 ** 3;
    try {
      await resetMemoryFixtures();
      await setMemory(dedicatedComputer, "running", 6);
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { localResources: { ...globalDefaults, memoryGb: 2 } },
      });
      await system.bot.update({
        where: { id: dedicatedBot },
        data: { localResources: { ...dedicatedOverride, memoryGb: 2 } },
      });
      await memoryRefusal(teamComputer, 2, host);
    } finally {
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { localResources: globalDefaults },
      });
      await system.bot.update({
        where: { id: dedicatedBot },
        data: { localResources: dedicatedOverride },
      });
      await resetMemoryFixtures();
    }
  });
});
