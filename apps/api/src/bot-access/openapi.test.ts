import { ClientError } from "@rakazo/core";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { BotAccess } from "./bot-access.js";
import { PUBLIC_API_OPENAPI as document, publicApiOpenApi } from "./openapi.js";
import { mountBotAccess, mountPublicApiRoutes } from "./public-api-routes.js";

describe("publicApiOpenApi", () => {
  it("describes the task API with JSON Schema bodies", () => {
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining(["/tasks", "/tasks/{id}", "/tasks/{id}/messages"]),
    );
    expect(document.components.schemas.CreateTaskInput).toMatchObject({
      type: "object",
      required: expect.arrayContaining(["bot", "input"]),
    });
    expect(document.components.schemas.Task).toMatchObject({
      properties: { status: { enum: expect.arrayContaining(["needs_input"]) } },
    });
    expect(JSON.stringify(document)).not.toContain('"$schema"');
    expect(document.info.description).toContain("Each key may make 60 requests a minute.");
  });

  it("reports a configured per-minute rate in the OpenAPI description and route", async () => {
    expect(publicApiOpenApi(1).info.description).toContain("Each key may make 1 request a minute.");
    expect(publicApiOpenApi(240).info.description).toContain(
      "Each key may make 240 requests a minute.",
    );

    const app = new Hono();
    mountPublicApiRoutes(app, {} as BotAccess, 180);
    const response = await app.request("/api/v1/openapi.json");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { info: { description: string } };
    expect(body.info.description).toContain("Each key may make 180 requests a minute.");
  });

  it("checks the follow limit before starting a live task stream", async () => {
    const app = new Hono();
    mountPublicApiRoutes(app, {
      authenticate: async () => ({}),
      getTask: async (_caller: unknown, id: string) => ({
        task: { status: id === "done" ? "completed" : "working" },
      }),
      assertCanFollow() {
        throw new ClientError("TOO_MANY_REQUESTS", "Too many open streams");
      },
      async *followTask() {
        yield { status: "completed" };
      },
    } as unknown as BotAccess);
    const limited = await app.request("/api/v1/tasks/live/events");
    expect(limited.status).toBe(429);
    const done = await app.request("/api/v1/tasks/done/events");
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("completed");
  });

  it("keeps a successful model list private without applying the task body limit", async () => {
    const app = new Hono();
    mountPublicApiRoutes(app, {
      authenticate: async () => ({}),
      listBots: async () => [],
    } as unknown as BotAccess);
    const response = await app.request("/api/v1/models", {
      headers: { "content-length": "10000000" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("reads a large body only for a valid key", async () => {
    const app = new Hono();
    const authenticate = vi.fn(async () => ({}));
    mountPublicApiRoutes(app, { authenticate } as unknown as BotAccess);
    const pulled = vi.fn();
    const post = () =>
      app.request("/api/v1/tasks", {
        method: "POST",
        body: new ReadableStream({
          pull(controller) {
            pulled();
            controller.enqueue(new Uint8Array(1024 * 1024));
          },
        }),
        duplex: "half",
      } as RequestInit);
    expect((await post()).status).toBe(413);
    pulled.mockClear();
    authenticate.mockRejectedValue(new ClientError("UNAUTHORIZED", "Invalid API key"));
    expect((await post()).status).toBe(401);
    expect(pulled.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("keeps bot replies out of caches while the public schema stays cacheable", async () => {
    const app = new Hono();
    await mountBotAccess(
      app,
      { encryptionKey: "0".repeat(64), auth: { syncApiKeyRateLimit: async () => {} } } as never,
      undefined,
    );
    for (const path of ["/api/v1/models", "/api/v1/tasks/example", "/api/mcp"]) {
      const response = await app.request(path);
      expect(response.status, path).toBe(401);
      expect(response.headers.get("cache-control"), path).toBe("no-store");
    }
    const schema = await app.request("/api/v1/openapi.json");
    expect(schema.headers.get("cache-control")).toContain("public");
  });

  it("propagates startup rate-limit sync failure before mounting public routes", async () => {
    const app = new Hono();
    const syncApiKeyRateLimit = vi.fn(async () => {
      throw new Error("db unavailable");
    });
    await expect(
      mountBotAccess(
        app,
        {
          encryptionKey: "0".repeat(64),
          auth: { syncApiKeyRateLimit },
        } as never,
        undefined,
      ),
    ).rejects.toThrow("db unavailable");
    expect((await app.request("/api/v1/openapi.json")).status).toBe(404);
  });
});
