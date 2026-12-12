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
        "/organizations",
        "/organizations/{id}",
        "/organizations/{id}/spaces",
        "/spaces/{id}",
        "/spaces/{id}/bots",
        "/spaces/{id}/bots/{botId}",
      ]),
    );
    expect(document.components.schemas.CreateTaskInput).toMatchObject({
      type: "object",
      required: expect.arrayContaining(["bot", "input"]),
    });
    expect(document.components.schemas.Task).toMatchObject({
      properties: { status: { enum: expect.arrayContaining(["needs_input"]) } },
    });
    expect(document.components.schemas.Organization).toMatchObject({
      type: "object",
      required: expect.arrayContaining(["id", "name", "role", "defaultSpaceId"]),
    });
    expect(document.components.schemas.Space).toMatchObject({
      type: "object",
      required: expect.arrayContaining(["id", "name", "organizationId", "isDefault", "canManage"]),
    });
    expect(document.components.schemas.Bot).toMatchObject({
      properties: { createdByYou: { type: "boolean" } },
    });
    expect(document.components.schemas.UpdateBotInput).toMatchObject({
      type: "object",
      properties: expect.objectContaining({ name: expect.anything(), color: expect.anything() }),
    });
    expect(document.paths["/organizations"].get.responses["403"].description).toContain("role");
    expect(document.paths["/organizations"].get.responses["404"].description).toContain(
      "organization",
    );
    expect(document.paths["/spaces/{id}"].delete.responses["409"].description).toContain(
      "deletion",
    );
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
