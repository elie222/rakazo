import { PAGE_APP_API_PATH, PAGE_APP_TOKEN_PREFIX } from "@rakazo/contracts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { mountPageAppRoutes } from "./page-app-routes.js";

describe("mountPageAppRoutes /changes", () => {
  it("returns 499 without subscribing when the request signal is already aborted", async () => {
    const app = new Hono();
    const followSpaceChanges = vi.fn();
    const tokenRecord = {
      id: "pat-1",
      spaceId: "space-1",
      pageId: "page-1",
      abilities: [],
      lastUsedAt: new Date(),
      user: { id: "user-1", email: "user@example.test", deactivatedAt: null },
    };
    const prisma = {
      pageApp: {
        findUnique: vi.fn(async () => tokenRecord),
      },
      space: {
        findUnique: vi.fn(async () => ({ pausedAt: null })),
      },
      spaceMember: {
        findFirst: vi.fn(async () => ({
          spaceId: "space-1",
          userId: "user-1",
          role: "OWNER",
          space: { id: "space-1", status: "ACTIVE", pausedAt: null },
        })),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };

    mountPageAppRoutes(
      app,
      {
        prisma,
        events: { followSpaceChanges },
        sessionActor: async () => null,
      } as never,
      () => "127.0.0.1",
    );

    const request = new Request(`https://rakazo.example.test${PAGE_APP_API_PATH}/changes`, {
      headers: { authorization: `Bearer ${PAGE_APP_TOKEN_PREFIX}${"a".repeat(43)}` },
      signal: AbortSignal.abort(),
    });
    const response = await app.fetch(request);

    expect(response.status).toBe(499);
    expect(followSpaceChanges).not.toHaveBeenCalled();
  });
});
