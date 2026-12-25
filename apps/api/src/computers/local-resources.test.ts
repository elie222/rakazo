import { totalmem } from "node:os";
import type { LocalComputerSizing } from "@rakazo/adapter-kit";
import type { LocalComputerResources } from "@rakazo/contracts";
import { DEFAULT_LOCAL_COMPUTER_RESOURCES, LOCAL_SETTINGS_TOKEN_HEADER } from "@rakazo/contracts";
import { LOCAL_COMPUTER_RESOURCES_PATH } from "@rakazo/contracts/local-settings";
import type { PrismaClient } from "@rakazo/db";
import { activeLocalComputerMemoryWhere, deploymentModelChangesScope, Prisma } from "@rakazo/db";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { mountLocalComputerHost } from "./local-settings.js";

const token = "ab".repeat(32);
const hostMemoryGb = () => Math.round(totalmem() / 1024 ** 3);
const expectedState = (
  defaults: LocalComputerResources,
  counts: {
    inheritedCount?: number;
    overriddenMemoryGb?: number;
    reservedMemoryGb?: number;
    retainedMemoryGb?: number;
  } = {},
) => ({
  defaults,
  inheritedCount: 0,
  overriddenMemoryGb: 0,
  reservedMemoryGb: 0,
  hostMemoryGb: hostMemoryGb(),
  ...counts,
});

const savedDefaults: LocalComputerResources = {
  memoryGb: 4,
  cpus: 4,
  screenTimeoutSeconds: 60,
  autoRecovery: false,
};
const otherDefaults: LocalComputerResources = {
  memoryGb: 8,
  cpus: 8,
  screenTimeoutSeconds: 120,
  autoRecovery: true,
};

type ComputerRow = {
  scope: string;
  state: string;
  kind: string;
  localMemoryGb?: number | null;
  bot?: { id?: string; localResources?: unknown };
};

type MemoryWhereBranch = {
  state?: string | { in: string[] };
  kind?: { in: string[] };
  localMemoryGb?: { not: null };
};

function matchesMemoryWhere(computer: ComputerRow, branch: MemoryWhereBranch) {
  if (typeof branch.state === "string") {
    if (branch.state !== computer.state) return false;
  } else if (branch.state && !branch.state.in.includes(computer.state)) {
    return false;
  }
  if (branch.kind && !branch.kind.in.includes(computer.kind)) return false;
  if (branch.localMemoryGb && computer.localMemoryGb == null) return false;
  return true;
}

type FixtureOptions = {
  sandboxProvider?: string;
  storedDefaults?: unknown;
  computers?: ComputerRow[];
  sizing?: LocalComputerSizing;
};

function fixture(options: FixtureOptions = {}) {
  const state: { storedDefaults: unknown } = { storedDefaults: options.storedDefaults };
  const updateMany = vi.fn(async () => ({ count: 0 }));
  const findUnique = vi.fn(async () => {
    if (state.storedDefaults === undefined) return null;
    return {
      localResources: state.storedDefaults === Prisma.DbNull ? null : state.storedDefaults,
    };
  });
  const upsert = vi.fn(async (args: { update: { localResources: unknown } }) => {
    state.storedDefaults = args.update.localResources;
    return { id: "default" };
  });
  const publishSpaceChange = vi.fn(async () => {});
  const computerFindMany = vi.fn(async (args: { where: { OR: MemoryWhereBranch[] } }) =>
    (options.computers ?? [])
      .filter((computer) => args.where.OR.some((branch) => matchesMemoryWhere(computer, branch)))
      .map(({ scope, state, localMemoryGb, bot }) => ({
        scope,
        state,
        localMemoryGb: localMemoryGb ?? null,
        bots: bot ? [{ id: bot.id ?? "bot-1", localResources: bot.localResources ?? null }] : [],
      })),
  );
  const app = new Hono();
  mountLocalComputerHost(app, {
    token,
    sandboxProvider: options.sandboxProvider ?? "local-vm",
    sizing: options.sizing,
    events: { publishSpaceChange },
    prisma: {
      deploymentSettings: { upsert, updateMany, findUnique },
      computer: { findMany: computerFindMany },
    } as unknown as PrismaClient,
  });
  const request = (body = "{}", supplied: string | null = token) =>
    app.request(LOCAL_COMPUTER_RESOURCES_PATH, {
      method: "POST",
      headers: {
        ...(supplied === null ? {} : { [LOCAL_SETTINGS_TOKEN_HEADER]: supplied }),
        cookie: "session=fake",
      },
      body,
    });
  return { request, upsert, findUnique, computerFindMany, publishSpaceChange };
}

describe("native local computer resource defaults", () => {
  it("refuses session cookies without the private native token", async () => {
    const f = fixture();
    for (const supplied of [null, "", "cd".repeat(32), `${token}x`]) {
      expect((await f.request(JSON.stringify({ resources: savedDefaults }), supplied)).status).toBe(
        401,
      );
    }
    expect(f.findUnique).not.toHaveBeenCalled();
    expect(f.upsert).not.toHaveBeenCalled();
    expect(f.publishSpaceChange).not.toHaveBeenCalled();
  });

  it("is unavailable for a provider that does not support local resources", async () => {
    for (const sandboxProvider of ["docker", "e2b", "fake"]) {
      const f = fixture({ sandboxProvider, storedDefaults: savedDefaults });
      expect((await f.request(JSON.stringify({ resources: otherDefaults }))).status).toBe(403);
      expect(f.findUnique).not.toHaveBeenCalled();
      expect(f.computerFindMany).not.toHaveBeenCalled();
      expect(f.upsert).not.toHaveBeenCalled();
      expect(f.publishSpaceChange).not.toHaveBeenCalled();
    }
  });

  it("accepts only an empty object to read or a strictly valid resources value", async () => {
    const f = fixture();
    const invalidBodies = [
      "",
      "{",
      "null",
      "[]",
      '{"other":1}',
      '{"resources":null,"extra":1}',
      '{"resources":{}}',
      '{"resources":{"memoryGb":3,"cpus":2,"screenTimeoutSeconds":30,"autoRecovery":true}}',
      '{"resources":{"memoryGb":2,"cpus":2,"screenTimeoutSeconds":30}}',
      '{"resources":{"memoryGb":2,"cpus":2,"screenTimeoutSeconds":30,"autoRecovery":true,"extra":1}}',
    ];
    for (const body of invalidBodies) expect((await f.request(body)).status).toBe(400);
    expect((await f.request("x".repeat(1025))).status).toBe(413);
    expect(f.upsert).not.toHaveBeenCalled();
    expect(f.findUnique).not.toHaveBeenCalled();
    expect(f.publishSpaceChange).not.toHaveBeenCalled();
  });

  it("reads defaults, saves deployment defaults and resets them to inherit", async () => {
    const scenarios: { sizing?: LocalComputerSizing; saved: LocalComputerResources }[] = [
      { saved: savedDefaults },
      {
        sizing: { cpus: 3, memoryGb: 8 },
        saved: {
          ...DEFAULT_LOCAL_COMPUTER_RESOURCES,
          cpus: 3,
          memoryGb: 8,
          screenTimeoutSeconds: 60,
          autoRecovery: false,
        },
      },
    ];
    for (const { sizing, saved: next } of scenarios) {
      const f = fixture({ sizing });
      const builtIn = { ...DEFAULT_LOCAL_COMPUTER_RESOURCES, ...sizing };
      expect(await (await f.request("{}")).json()).toEqual(expectedState(builtIn));

      const saved = await f.request(JSON.stringify({ resources: next }));
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual(expectedState(next));
      expect(f.upsert).toHaveBeenLastCalledWith({
        where: { id: "default" },
        create: { id: "default", localResources: next },
        update: { localResources: next },
      });
      expect(await (await f.request("{}")).json()).toMatchObject({ defaults: next });

      const reset = await f.request(JSON.stringify({ resources: null }));
      expect(reset.status).toBe(200);
      expect(await reset.json()).toEqual(expectedState(builtIn));
      expect(f.upsert).toHaveBeenLastCalledWith({
        where: { id: "default" },
        create: { id: "default", localResources: Prisma.DbNull },
        update: { localResources: Prisma.DbNull },
      });
    }
  });

  it("signals local resource defaults only after a committed save or reset", async () => {
    const f = fixture();
    expect((await f.request("{}")).status).toBe(200);
    expect(f.publishSpaceChange).not.toHaveBeenCalled();

    expect((await f.request(JSON.stringify({ resources: savedDefaults }))).status).toBe(200);
    expect(f.publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
      deploymentModelChangesScope,
      "localResources",
    );
    expect(f.upsert).toHaveBeenCalledBefore(f.publishSpaceChange);

    expect((await f.request(JSON.stringify({ resources: null }))).status).toBe(200);
    expect(f.publishSpaceChange).toHaveBeenCalledTimes(2);
    expect(f.publishSpaceChange).toHaveBeenLastCalledWith(
      deploymentModelChangesScope,
      "localResources",
    );
  });

  it("does not signal local resource defaults when the write fails", async () => {
    const f = fixture();
    f.upsert.mockRejectedValueOnce(new Error("write failed"));
    expect((await f.request(JSON.stringify({ resources: savedDefaults }))).status).toBe(500);
    expect(f.publishSpaceChange).not.toHaveBeenCalled();
  });

  it("refuses resources that are neither presets nor the provider defaults", async () => {
    const f = fixture({ sizing: { cpus: 3, memoryGb: 8 } });
    for (const resources of [
      { memoryGb: 3, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
      { memoryGb: 8, cpus: 5, screenTimeoutSeconds: 30, autoRecovery: true },
    ]) {
      expect((await f.request(JSON.stringify({ resources }))).status).toBe(400);
    }
    expect(f.upsert).not.toHaveBeenCalled();
    expect(f.publishSpaceChange).not.toHaveBeenCalled();
  });

  it("ignores stored defaults and bot overrides the provider sizing does not allow", async () => {
    const sizing = { cpus: 3, memoryGb: 8 };
    const f = fixture({
      sizing,
      storedDefaults: { ...savedDefaults, memoryGb: 3 },
      computers: [
        {
          scope: "dedicated",
          state: "running",
          kind: "local-vm",
          bot: { id: "bot-custom", localResources: { ...otherDefaults, cpus: 5 } },
        },
        {
          scope: "dedicated",
          state: "running",
          kind: "local-vm",
          bot: {
            id: "bot-host",
            localResources: {
              memoryGb: 8,
              cpus: 3,
              screenTimeoutSeconds: 60,
              autoRecovery: false,
            },
          },
        },
      ],
    });
    expect(await (await f.request("{}")).json()).toEqual(
      expectedState(
        { ...DEFAULT_LOCAL_COMPUTER_RESOURCES, ...sizing },
        { inheritedCount: 1, overriddenMemoryGb: 8, reservedMemoryGb: 16 },
      ),
    );
  });

  it("falls back to the built-in defaults when the stored value is invalid", async () => {
    const f = fixture({ storedDefaults: { ...savedDefaults, memoryGb: 3 } });
    expect(await (await f.request("{}")).json()).toEqual(
      expectedState(DEFAULT_LOCAL_COMPUTER_RESOURCES),
    );
  });

  it("counts active VMs and applies only valid dedicated bot overrides", async () => {
    const f = fixture({
      storedDefaults: savedDefaults,
      computers: [
        {
          scope: "team",
          state: "running",
          kind: "local-vm",
          bot: { id: "bot-team", localResources: otherDefaults },
        },
        {
          scope: "member",
          state: "booting",
          kind: "local-vm",
          bot: { id: "bot-member", localResources: otherDefaults },
        },
        { scope: "dedicated", state: "booting", kind: "local-vm" },
        {
          scope: "dedicated",
          state: "running",
          kind: "local-vm",
          bot: { id: "bot-dedicated", localResources: otherDefaults },
        },
        {
          scope: "dedicated",
          state: "running",
          kind: "local-vm",
          bot: {
            id: "bot-dedicated-two",
            localResources: {
              memoryGb: 6,
              cpus: 4,
              screenTimeoutSeconds: 60,
              autoRecovery: false,
            },
          },
        },
        {
          scope: "dedicated",
          state: "running",
          kind: "local-vm",
          bot: { id: "bot-invalid", localResources: { ...otherDefaults, memoryGb: 3 } },
        },
        {
          scope: "dedicated",
          state: "stopped",
          kind: "local-vm",
          bot: { id: "bot-stopped", localResources: otherDefaults },
        },
        {
          scope: "dedicated",
          state: "running",
          kind: "docker",
          bot: { id: "bot-docker", localResources: otherDefaults },
        },
        {
          scope: "dedicated",
          state: "running",
          kind: "fake",
          bot: { id: "bot-fake", localResources: otherDefaults },
        },
      ],
    });
    const counts = { inheritedCount: 4, overriddenMemoryGb: 14, reservedMemoryGb: 12 };
    expect(await (await f.request("{}")).json()).toEqual(expectedState(savedDefaults, counts));
    expect(f.computerFindMany).toHaveBeenCalledOnce();
    expect(f.findUnique).toHaveBeenCalledOnce();
    expect(f.computerFindMany).toHaveBeenCalledWith({
      where: activeLocalComputerMemoryWhere(["local-vm"]),
      select: {
        scope: true,
        state: true,
        localMemoryGb: true,
        bots: {
          where: { archivedAt: null, computer: { scope: "dedicated" } },
          select: { id: true, localResources: true },
          take: 1,
        },
      },
    });

    const saved = await f.request(JSON.stringify({ resources: otherDefaults }));
    expect(await saved.json()).toEqual(expectedState(otherDefaults, counts));
  });

  it("reserves actual snapshots across failed cleanup, reclaim and kind-changing boots until cleared", async () => {
    const sizing = { cpus: 3, memoryGb: 2.5 };
    const customOverride: LocalComputerResources = { ...otherDefaults, memoryGb: 2.5 };
    const failedReclaim: ComputerRow = {
      scope: "team",
      state: "error",
      kind: "docker",
      localMemoryGb: 8,
    };
    const computers: ComputerRow[] = [
      { scope: "team", state: "running", kind: "local-vm", localMemoryGb: 6 },
      {
        scope: "team",
        state: "running",
        kind: "local-vm",
        bot: { id: "bot-legacy" },
      },
      { scope: "team", state: "booting", kind: "docker", localMemoryGb: 2.5 },
      {
        scope: "dedicated",
        state: "suspending",
        kind: "local-vm",
        localMemoryGb: 8,
        bot: { id: "bot-suspending", localResources: customOverride },
      },
      {
        scope: "dedicated",
        state: "running",
        kind: "local-vm",
        localMemoryGb: 6,
        bot: { id: "bot-running", localResources: customOverride },
      },
      {
        scope: "team",
        state: "error",
        kind: "local-vm",
        localMemoryGb: 5.5,
      },
      {
        scope: "dedicated",
        state: "quarantined",
        kind: "local-vm",
        localMemoryGb: 8,
        bot: { id: "bot-isolated", localResources: customOverride },
      },
      failedReclaim,
      { scope: "team", state: "quarantined", kind: "docker" },
      { scope: "team", state: "suspended", kind: "local-vm", localMemoryGb: 8 },
      { scope: "team", state: "running", kind: "docker", localMemoryGb: 8 },
    ];
    const f = fixture({ sizing, storedDefaults: savedDefaults, computers });
    const counts = {
      inheritedCount: 3,
      overriddenMemoryGb: 6,
      reservedMemoryGb: 48,
      retainedMemoryGb: 22,
    };
    expect(await (await f.request("{}")).json()).toEqual(expectedState(savedDefaults, counts));
    const saved = await f.request(JSON.stringify({ resources: otherDefaults }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual(expectedState(otherDefaults, counts));
    failedReclaim.localMemoryGb = null;
    expect(await (await f.request("{}")).json()).toEqual(
      expectedState(otherDefaults, { ...counts, reservedMemoryGb: 40, retainedMemoryGb: 14 }),
    );
  });
});
