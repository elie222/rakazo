import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { BotAccess, KeyCaller } from "./bot-access.js";
import { ApiKeyRefusal } from "./bot-access.js";
import { mountPublicApiRoutes } from "./public-api-routes.js";

const CALLER: KeyCaller = { userId: "user-1", email: "user@rakazo.test", keyId: "key-1" };
const AUTH = { authorization: "Bearer rkz_key" };
const EMPTY_PAGE = {
  object: "list" as const,
  data: [],
  has_more: false,
  next_cursor: null,
  latest_cursor: null,
  reset: false,
};

function setup(overrides: Partial<BotAccess> = {}) {
  const app = new Hono();
  const access = {
    authenticate: vi.fn(async () => CALLER),
    listBotMessages: vi.fn(async () => EMPTY_PAGE),
    ...overrides,
  } as unknown as BotAccess;
  mountPublicApiRoutes(app, access);
  return { app, access };
}

describe("public chat history route", () => {
  it("pages a bot's conversation for the key's person", async () => {
    const { app, access } = setup();
    const response = await app.request("/api/v1/spaces/space-1/bots/bot-1/messages?limit=2", {
      headers: AUTH,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual(EMPTY_PAGE);
    expect(access.listBotMessages).toHaveBeenCalledWith(CALLER, "space-1", "bot-1", {
      limit: 2,
    });
  });

  it("passes one opaque cursor through", async () => {
    const { app, access } = setup();
    await app.request("/api/v1/spaces/space-1/bots/bot-1/messages?limit=2&after=cursor-1", {
      headers: AUTH,
    });
    expect(access.listBotMessages).toHaveBeenCalledWith(CALLER, "space-1", "bot-1", {
      limit: 2,
      after: "cursor-1",
    });
  });

  it("refuses both cursors and an invalid limit", async () => {
    const { app, access } = setup();
    for (const query of ["before=a&after=b", "limit=101", "limit=0"]) {
      const response = await app.request(`/api/v1/spaces/space-1/bots/bot-1/messages?${query}`, {
        headers: AUTH,
      });
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      await expect(response.json()).resolves.toMatchObject({
        error: { status: 400, message: expect.any(String) },
      });
    }
    expect(access.listBotMessages).not.toHaveBeenCalled();
  });

  it("answers a missing key as unauthorized", async () => {
    const { app } = setup({
      authenticate: vi.fn(async () => {
        throw new ApiKeyRefusal("UNAUTHORIZED", "Missing API key");
      }),
    });
    const response = await app.request("/api/v1/spaces/space-1/bots/bot-1/messages");
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({
      error: { message: "Missing API key", status: 401 },
    });
  });
});
