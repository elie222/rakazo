import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { placeBot } from "./cluster-placement.js";
import { CLUSTER_KIND } from "./cluster-sandbox.js";
import {
  allowComputerEgress,
  revokeComputerEgress,
  revokeEndedRunEgress,
} from "./computer-egress.js";
import type { SandboxHostClients } from "./sandbox-hosts.js";
import { removeSandboxHost } from "./sandbox-hosts.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("governed computer egress (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  let computerId: string;
  const address = `egress-${randomUUID()}@example.test`;
  const hostNames = [
    `egress-a-${randomUUID().slice(0, 8)}`,
    `egress-b-${randomUUID().slice(0, 8)}`,
  ];
  const setEgress = vi.fn();
  const hosts = { forHost: async () => ({ setEgress }) } as unknown as SandboxHostClients;
  const deps = () => ({ prisma, hosts });

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = asSystem(db.prisma);
    identity = await runAsSystem("egress fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    close = async () => {
      await prisma.messagingIdentity.deleteMany({ where: { address } });
      await prisma.organization.deleteMany({ where: { id: identity.spaceId } });
      await prisma.user.deleteMany({ where: { id: identity.userId } });
      await prisma.sandboxHost.deleteMany({ where: { name: { in: hostNames } } });
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    const [first] = await Promise.all(
      hostNames.map((name) =>
        prisma.sandboxHost.create({
          data: {
            name,
            supervisorUrl: "http://127.0.0.1:1",
            tokenCipher: "unused",
            status: "healthy",
          },
        }),
      ),
    );
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: identity.botId } });
    computerId = bot.computerId!;
    await prisma.computer.update({
      where: { id: computerId },
      data: { kind: CLUSTER_KIND, hostId: first!.id, providerRef: "machine-1" },
    });
  });

  afterAll(async () => {
    await close?.();
  });

  beforeEach(async () => {
    setEgress.mockReset();
    setEgress.mockImplementation(
      async (_ref, policy: { grants: Array<{ id: string; expiresAt: string }> }) => ({
        bridge: "b",
        chain: "c",
        grants: policy.grants.map((grant) => ({ ...grant, addresses: [] })),
      }),
    );
    await prisma.computerEgressGrant.deleteMany({ where: { computerId } });
  });

  const open = (extra: { effectId?: string; runId?: string } = {}) =>
    allowComputerEgress(deps(), {
      computerId,
      destinations: [{ host: "203.0.113.5", ports: [443] }],
      ttlSeconds: 600,
      source: "approval",
      actor: "test",
      ...extra,
    });

  it("opens one grant per approval, and refuses a retry once it has closed", async () => {
    const effectId = `effect-${randomUUID()}`;
    const first = await open({ effectId });
    const again = await open({ effectId });
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, grant: { id: first.grant.id } });
    expect(setEgress).toHaveBeenCalledTimes(1);

    await revokeComputerEgress(deps(), { computerId, grantId: first.grant.id, actor: "test" });
    await expect(open({ effectId })).rejects.toThrow(/already closed/);
  });

  it("sends each policy with a later revision than the last, and caps live grants", async () => {
    await open();
    await open();
    const [first, second] = setEgress.mock.calls.map((call) => call[1].revision as number);
    expect(second).toBeGreaterThan(first!);
    await prisma.computerEgressGrant.createMany({
      data: Array.from({ length: 30 }, () => ({
        computerId,
        destinations: [{ host: "203.0.113.9" }],
        expiresAt: new Date(Date.now() + 60_000),
        source: "operator",
      })),
    });
    await expect(open()).rejects.toThrow(/at most 32 grants/);
    // A renewal swaps one grant for another, so a computer at its limit can still renew.
    const [firstGrant] = await prisma.computerEgressGrant.findMany({ where: { computerId } });
    await expect(
      allowComputerEgress(deps(), {
        computerId,
        destinations: [{ host: "203.0.113.5", ports: [443] }],
        ttlSeconds: 600,
        source: "baseline",
        actor: "test",
        replaces: firstGrant!.id,
      }),
    ).resolves.toMatchObject({ created: true });
  });

  it("takes a grant back when the host refuses it, so the approval can be retried", async () => {
    const effectId = `effect-${randomUUID()}`;
    setEgress.mockRejectedValueOnce(new Error("host said no"));
    await expect(open({ effectId })).rejects.toThrow("host said no");
    expect(await prisma.computerEgressGrant.count({ where: { computerId } })).toBe(0);
    const refused = await prisma.clusterEvent.findFirst({
      where: { computerId, action: "egress.refused" },
      orderBy: { seq: "desc" },
    });
    expect(refused?.facts).toMatchObject({ grantId: expect.any(String) });
    expect((await open({ effectId })).created).toBe(true);
  });

  it("closes an ended run's grants, even when its host is down, and leaves the rest", async () => {
    // A run that has ended may not open egress at all.
    await expect(open({ runId: `run-${randomUUID()}` })).rejects.toThrow(/has ended/);
    // One opened while its run went: the sweep closes it once the run has ended.
    const ended = {
      grant: await prisma.computerEgressGrant.create({
        data: {
          computerId,
          destinations: [{ host: "203.0.113.5", ports: [443] }],
          expiresAt: new Date(Date.now() + 600_000),
          source: "approval",
          runId: `run-${randomUUID()}`,
        },
      }),
    };
    const operator = await open();
    setEgress.mockRejectedValue(new Error("host is down"));
    await revokeEndedRunEgress(deps());
    const after = await prisma.computerEgressGrant.findMany({ where: { computerId } });
    expect(after.find((grant) => grant.id === ended.grant.id)?.revokedAt).not.toBeNull();
    expect(after.find((grant) => grant.id === operator.grant.id)?.revokedAt).toBeNull();
  });

  it("moves a bot off a host that is down, leaving its machine there", async () => {
    const sandbox = { destroy: vi.fn(async () => {}) };
    const first = await placeBot(
      { prisma, hosts, home: {} as never, sandbox: sandbox as never },
      { botId: identity.botId, hostName: hostNames[0]!, actor: "test" },
    );
    await prisma.computer.update({
      where: { id: first.computerId },
      data: { providerRef: "machine-2" },
    });
    computerId = first.computerId;
    await open();
    await prisma.sandboxHost.update({
      where: { name: hostNames[0] },
      data: { status: "unavailable" },
    });
    const destroy = vi.fn(async () => {
      throw new Error("host is down");
    });
    const placed = await placeBot(
      { prisma, hosts, home: {} as never, sandbox: { destroy } as never },
      { botId: identity.botId, hostName: hostNames[1]!, actor: "test" },
    );
    expect(placed.changed).toBe(true);
    expect(destroy).toHaveBeenCalledOnce();
    const computer = await prisma.computer.findUniqueOrThrow({
      where: { id: placed.computerId },
      include: { host: true, egressGrants: { where: { revokedAt: null } } },
    });
    expect(computer.host?.name).toBe(hostNames[1]);
    expect(computer.providerRef).toBeNull();
    expect(computer.egressGrants).toHaveLength(0);
    const moved = await prisma.clusterEvent.findFirst({
      where: { computerId: placed.computerId, action: "placement.moved" },
      orderBy: { seq: "desc" },
    });
    expect(moved?.facts).toMatchObject({
      from: hostNames[0],
      leftOnHost: "machine-2",
      leftFor: { homeKey: computer.homeKey },
    });
  });

  it("keeps a host that still holds a moved bot's machine unless told it is gone", async () => {
    const secrets = { isRemote: () => false, delete: vi.fn() };
    // The fixture's first computer was pinned there directly; only the moved machine remains.
    await prisma.computer.updateMany({
      where: { host: { name: hostNames[0] } },
      data: { hostId: null },
    });
    await expect(removeSandboxHost({ prisma, secrets }, hostNames[0]!, "test")).rejects.toThrow(
      /not deleted yet/,
    );
    await expect(
      removeSandboxHost({ prisma, secrets }, hostNames[0]!, "test", { abandonLeftBehind: true }),
    ).resolves.toEqual({ abandoned: 1 });
  });

  it("does not move a bot while its computer is being switched", async () => {
    await prisma.bot.update({ where: { id: identity.botId }, data: { computerSwitching: true } });
    try {
      await expect(
        placeBot(
          { prisma, hosts, home: {} as never, sandbox: { destroy: vi.fn() } as never },
          { botId: identity.botId, hostName: hostNames[1]!, actor: "test" },
        ),
      ).rejects.toThrow(/busy/);
    } finally {
      await prisma.bot.update({
        where: { id: identity.botId },
        data: { computerSwitching: false },
      });
    }
  });
});
