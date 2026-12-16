import { totalmem } from "node:os";
import type { LocalComputerSizing } from "@rakazo/adapter-kit";
import type { LocalComputerResources } from "@rakazo/contracts";
import { DEFAULT_LOCAL_COMPUTER_RESOURCES, LOCAL_SETTINGS_TOKEN_HEADER } from "@rakazo/contracts";
import { LOCAL_COMPUTER_RESOURCES_PATH } from "@rakazo/contracts/local-settings";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { mountLocalComputerHost } from "./local-settings.js";

const token = "ab".repeat(32);
const hostMemoryGb = () => Math.round(totalmem() / 1024 ** 3);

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
  bot?: { id?: string; localResources?: unknown };
};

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
  const computerFindMany = vi.fn(
    async (args: { where: { state: { in: string[] }; kind: { in: string[] } } }) =>
      (options.computers ?? [])
        .filter(
          (computer) =>
            args.where.state.in.includes(computer.state) &&
            args.where.kind.in.includes(computer.kind),
        )
        .map(({ scope, bot }) => ({
          scope,
          bots: bot ? [{ id: bot.id ?? "bot-1", localResources: bot.localResources ?? null }] : [],
        })),
  );
  const app = new Hono();
  mountLocalComputerHost(app, {
    token,
    sandboxProvider: options.sandboxProvider ?? "local-vm",
    sizing: options.sizing,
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
  return { request, upsert, findUnique, computerFindMany };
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
  });

  it("is unavailable for a provider that does not support local resources", async () => {
    for (const sandboxProvider of ["docker", "e2b", "fake"]) {
      const f = fixture({ sandboxProvider, storedDefaults: savedDefaults });
      expect((await f.request(JSON.stringify({ resources: otherDefaults }))).status).toBe(403);
      expect(f.findUnique).not.toHaveBeenCalled();
      expect(f.computerFindMany).not.toHaveBeenCalled();
      expect(f.upsert).not.toHaveBeenCalled();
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
  });

  it("reads defaults, saves deployment defaults and resets them to inherit", async () => {
    const f = fixture();
    expect(await (await f.request("{}")).json()).toEqual({
      defaults: DEFAULT_LOCAL_COMPUTER_RESOURCES,
      inheritedCount: 0,
      overriddenMemoryGb: 0,
      hostMemoryGb: hostMemoryGb(),
    });

    const saved = await f.request(JSON.stringify({ resources: savedDefaults }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      defaults: savedDefaults,
      inheritedCount: 0,
      overriddenMemoryGb: 0,
      hostMemoryGb: hostMemoryGb(),
    });
    expect(f.upsert).toHaveBeenLastCalledWith({
      where: { id: "default" },
      create: { id: "default", localResources: savedDefaults },
      update: { localResources: savedDefaults },
    });

    const reset = await f.request(JSON.stringify({ resources: null }));
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual({
      defaults: DEFAULT_LOCAL_COMPUTER_RESOURCES,
      inheritedCount: 0,
      overriddenMemoryGb: 0,
      hostMemoryGb: hostMemoryGb(),
    });
    expect(f.upsert).toHaveBeenLastCalledWith({
      where: { id: "default" },
      create: { id: "default", localResources: Prisma.DbNull },
      update: { localResources: Prisma.DbNull },
    });
  });

  it("uses the provider sizing for defaults, saves another setting with it, and resets to it", async () => {
    const sizing = { cpus: 3, memoryGb: 8 };
    const providerDefaults: LocalComputerResources = {
      ...DEFAULT_LOCAL_COMPUTER_RESOURCES,
      ...sizing,
    };
    const changed: LocalComputerResources = {
      ...providerDefaults,
      screenTimeoutSeconds: 60,
      autoRecovery: false,
    };
    const f = fixture({ sizing });
    expect(await (await f.request("{}")).json()).toEqual({
      defaults: providerDefaults,
      inheritedCount: 0,
      overriddenMemoryGb: 0,
      hostMemoryGb: hostMemoryGb(),
    });

    const saved = await f.request(JSON.stringify({ resources: changed }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      defaults: changed,
      inheritedCount: 0,
      overriddenMemoryGb: 0,
      hostMemoryGb: hostMemoryGb(),
    });
    expect(f.upsert).toHaveBeenLastCalledWith({
      where: { id: "default" },
      create: { id: "default", localResources: changed },
      update: { localResources: changed },
    });
    expect(await (await f.request("{}")).json()).toMatchObject({ defaults: changed });

    const reset = await f.request(JSON.stringify({ resources: null }));
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual({
      defaults: providerDefaults,
      inheritedCount: 0,
      overriddenMemoryGb: 0,
      hostMemoryGb: hostMemoryGb(),
    });
    expect(f.upsert).toHaveBeenLastCalledWith({
      where: { id: "default" },
      create: { id: "default", localResources: Prisma.DbNull },
      update: { localResources: Prisma.DbNull },
    });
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
    expect(await (await f.request("{}")).json()).toEqual({
      defaults: { ...DEFAULT_LOCAL_COMPUTER_RESOURCES, ...sizing },
      inheritedCount: 1,
      overriddenMemoryGb: 8,
      hostMemoryGb: hostMemoryGb(),
    });
  });

  it("falls back to the built-in defaults when the stored value is invalid", async () => {
    const f = fixture({ storedDefaults: { ...savedDefaults, memoryGb: 3 } });
    expect(await (await f.request("{}")).json()).toMatchObject({
      defaults: DEFAULT_LOCAL_COMPUTER_RESOURCES,
    });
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
    expect(await (await f.request("{}")).json()).toEqual({
      defaults: savedDefaults,
      inheritedCount: 4,
      overriddenMemoryGb: 14,
      hostMemoryGb: hostMemoryGb(),
    });
    expect(f.computerFindMany).toHaveBeenCalledOnce();
    expect(f.findUnique).toHaveBeenCalledOnce();
    expect(f.computerFindMany).toHaveBeenCalledWith({
      where: {
        state: { in: ["running", "booting"] },
        kind: { in: ["local-vm"] },
      },
      select: {
        scope: true,
        bots: {
          where: { archivedAt: null, computer: { scope: "dedicated" } },
          select: { id: true, localResources: true },
          take: 1,
        },
      },
    });

    const saved = await f.request(JSON.stringify({ resources: otherDefaults }));
    expect(await saved.json()).toMatchObject({
      defaults: otherDefaults,
      inheritedCount: 4,
      overriddenMemoryGb: 14,
    });
  });
});
