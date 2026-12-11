import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { BotAccess } from "./bot-access.js";
import { PUBLIC_API_OPENAPI as document, publicApiOpenApi } from "./openapi.js";
import { mountBotAccess, mountPublicApiRoutes } from "./public-api-routes.js";

describe("publicApiOpenApi", () => {
  it("describes the task API with JSON Schema bodies", () => {
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining([
        "/tasks",
        "/tasks/{id}",
        "/tasks/{id}/messages",
        "/spaces/{id}/bots/{botId}/messages",
      ]),
    );
    expect(document.components.schemas.CreateTaskInput).toMatchObject({
      type: "object",
      required: expect.arrayContaining(["bot", "input"]),
    });
    expect(document.components.schemas.Task).toMatchObject({
      properties: { status: { enum: expect.arrayContaining(["needs_input"]) } },
    });
    expect(document.components.schemas.ChatMessageList).toMatchObject({
      type: "object",
      required: expect.arrayContaining([
        "object",
        "data",
        "has_more",
        "next_cursor",
        "latest_cursor",
        "reset",
      ]),
      properties: expect.objectContaining({ data: expect.objectContaining({ type: "array" }) }),
    });
    expect(
      document.paths["/spaces/{id}/bots/{botId}/messages"].get.responses["404"].description,
    ).toContain("conversation");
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
