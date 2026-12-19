import type { ManagedBot, ManagedOrganization, ManagedSpace } from "@rakazo/contracts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { BotAccess, BotCaller, KeyCaller } from "./bot-access.js";
import { ApiKeyRefusal } from "./bot-access.js";
import { mountPublicApiRoutes } from "./public-api-routes.js";

const CALLER: KeyCaller = { userId: "user-1", email: "user@rakazo.test", keyId: "key-1" };
const AUTH = { authorization: "Bearer rkz_key" };

function managedBot(overrides: Partial<ManagedBot> = {}): ManagedBot {
  return {
    id: "bot-1",
    spaceId: "space-1",
    name: "Support",
    description: "",
    instructions: "",
    color: "#123456",
    notifyOnFinish: true,
    computerMode: "team",
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    conversationMode: "shared",
    createdByYou: true,
    archivedAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function managedOrganization(overrides: Partial<ManagedOrganization> = {}): ManagedOrganization {
  return { id: "org-1", name: "Acme", role: "owner", defaultSpaceId: "space-1", ...overrides };
}

function managedSpace(overrides: Partial<ManagedSpace> = {}): ManagedSpace {
  return {
    id: "space-1",
    name: "Space",
    organizationId: "org-1",
    isDefault: false,
    canManage: true,
    ...overrides,
  };
}

function setup(overrides: Partial<BotAccess> = {}) {
  const app = new Hono();
  const access = {
    authenticate: vi.fn(async () => CALLER),
    listOrganizations: vi.fn(async () => [managedOrganization()]),
    createOrganization: vi.fn(async () => managedOrganization()),
    listSpaces: vi.fn(async () => [managedSpace()]),
    createSpace: vi.fn(async () => managedSpace()),
    getBot: vi.fn(async () => managedBot()),
    updateBot: vi.fn(async () => managedBot()),
    removeBot: vi.fn(async () => ({ ok: true as const })),
    ...overrides,
  } as unknown as BotAccess;
  mountPublicApiRoutes(app, access);
  return { app, access };
}

const json = (body: unknown) => ({
  method: "POST",
  headers: { ...AUTH, "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("public management routes", () => {
  it("answers a missing key as unauthorized", async () => {
    const { app } = setup({
      authenticate: vi.fn(async () => {
        throw new ApiKeyRefusal("UNAUTHORIZED", "Missing API key");
      }),
    });
    const response = await app.request("/api/v1/organizations");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
    await expect(response.json()).resolves.toEqual({
      error: { message: "Missing API key", status: 401 },
    });
  });

  it("lists organizations for the key's person", async () => {
    const { app, access } = setup({
      listOrganizations: vi.fn(async () => [managedOrganization()]),
    });
    const response = await app.request("/api/v1/organizations", { headers: AUTH });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject([
      { id: "org-1", name: "Acme", role: "owner", defaultSpaceId: "space-1" },
    ]);
    expect(access.listOrganizations).toHaveBeenCalledWith(CALLER);
  });

  it("creates an organization and validates the name", async () => {
    const { app, access } = setup({
      createOrganization: vi.fn(async (_caller: BotCaller, input: { name: string }) =>
        managedOrganization({ id: "org-new", name: input.name }),
      ),
    });
    const created = await app.request("/api/v1/organizations", json({ name: "Acme" }));
    expect(created.status).toBe(201);
    await expect(created.json()).resolves.toMatchObject({ id: "org-new", name: "Acme" });
    expect(access.createOrganization).toHaveBeenCalledWith(CALLER, { name: "Acme" });

    const invalid = await app.request("/api/v1/organizations", json({}));
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toMatchObject({
      error: { status: 400, message: expect.stringContaining("name") },
    });
    expect(access.createOrganization).toHaveBeenCalledTimes(1);
  });

  it("creates a Space under an organization", async () => {
    const { app, access } = setup({
      createSpace: vi.fn(
        async (_caller: BotCaller, organizationId: string, input: { name: string }) =>
          managedSpace({ id: "space-new", name: input.name, organizationId }),
      ),
    });
    const response = await app.request(
      "/api/v1/organizations/org-1/spaces",
      json({ name: "Support" }),
    );
    expect(response.status).toBe(201);
    expect(access.createSpace).toHaveBeenCalledWith(CALLER, "org-1", { name: "Support" });
  });

  it("reads and deletes a bot through its Space", async () => {
    const { app, access } = setup({
      getBot: vi.fn(async () => managedBot({ id: "bot-1", name: "Support" })),
      removeBot: vi.fn(async () => ({ ok: true as const })),
    });
    const read = await app.request("/api/v1/spaces/space-1/bots/bot-1", { headers: AUTH });
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toMatchObject({ id: "bot-1", name: "Support" });
    expect(access.getBot).toHaveBeenCalledWith(CALLER, "space-1", "bot-1");

    const removed = await app.request("/api/v1/spaces/space-1/bots/bot-1", {
      method: "DELETE",
      headers: AUTH,
    });
    expect(removed.status).toBe(200);
    await expect(removed.json()).resolves.toEqual({ ok: true });
    expect(access.removeBot).toHaveBeenCalledWith(CALLER, "space-1", "bot-1");
  });

  it("changes a bot's general settings", async () => {
    const { app, access } = setup({
      updateBot: vi.fn(
        async (_caller: BotCaller, _spaceId: string, _botId: string, input: { name?: string }) =>
          managedBot({ name: input.name ?? "Support" }),
      ),
    });
    const response = await app.request("/api/v1/spaces/space-1/bots/bot-1", {
      ...json({ name: "Renamed" }),
      method: "PATCH",
    });
    expect(response.status).toBe(200);
    expect(access.updateBot).toHaveBeenCalledWith(CALLER, "space-1", "bot-1", {
      name: "Renamed",
    });
  });

  it("rejects empty and misspelled bot edits before calling the update", async () => {
    const { app, access } = setup();
    for (const body of [{}, { nam: "Renamed" }]) {
      const response = await app.request("/api/v1/spaces/space-1/bots/bot-1", {
        ...json(body),
        method: "PATCH",
      });
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toMatchObject({
        error: { status: 400, message: expect.any(String) },
      });
    }
    expect(access.updateBot).not.toHaveBeenCalled();
  });
});
