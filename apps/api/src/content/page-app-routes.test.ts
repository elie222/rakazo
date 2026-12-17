import { PAGE_APP_API_PATH, PAGE_APP_TOKEN_PREFIX } from "@rakazo/contracts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { mountPageAppRoutes } from "./page-app-routes.js";

function fixture() {
  const page = {
    id: "page-1",
    title: "Demos",
    visibility: "private",
    currentVersion: 1,
    sidebarPins: [],
    updatedAt: new Date(0),
    createdAt: new Date(0),
  };
  const source = {
    snapshot: { total: 43, hidden: "private" },
    widget: { layout: "metrics", fields: [{ label: "Month", path: ["total"] }] },
  };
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
    page: { findFirst: async () => page },
    pageVersion: {
      findUnique: async () => ({
        source: `/* page-sources\n${JSON.stringify({ sales: source })}\n*/`,
      }),
    },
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

  return { app, followSpaceChanges, page, source, prisma };
}

describe("mountPageAppRoutes", () => {
  it("only serves approved widget fields from a private page with a valid installation", async () => {
    const { app, page, source, prisma } = fixture();
    const read = (binding: string) =>
      app.request(`${PAGE_APP_API_PATH}/widget?binding=${binding}`, {
        headers: { authorization: `Bearer ${PAGE_APP_TOKEN_PREFIX}${"a".repeat(43)}` },
      });
    expect((await read("changed")).status).toBe(409);
    const response = await read("snapshot");
    expect(await response.json()).toEqual({
      title: "Demos",
      layout: "metrics",
      items: [{ label: "Month", value: "43" }],
      asOf: new Date(0).toISOString(),
    });
    page.visibility = "link";
    expect((await read("snapshot")).status).toBe(409);
    page.visibility = "private";
    Object.assign(source, { live: { tool: "read_sales" } });
    expect((await read("snapshot")).status).toBe(409);
    prisma.pageApp.findUnique.mockResolvedValueOnce(null as never);
    expect((await read("snapshot")).status).toBe(401);
  });

  it("returns 499 without subscribing when the request signal is already aborted", async () => {
    const { app, followSpaceChanges } = fixture();
    const request = new Request(`https://rakazo.example.test${PAGE_APP_API_PATH}/changes`, {
      headers: { authorization: `Bearer ${PAGE_APP_TOKEN_PREFIX}${"a".repeat(43)}` },
      signal: AbortSignal.abort(),
    });
    const response = await app.fetch(request);

    expect(response.status).toBe(499);
    expect(followSpaceChanges).not.toHaveBeenCalled();
  });
});
