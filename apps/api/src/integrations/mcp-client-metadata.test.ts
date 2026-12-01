import {
  MCP_CLIENT_METADATA_PATH,
  MCP_DESKTOP_CLIENT_METADATA_PATH,
  MCP_LOOPBACK_REDIRECT_URI,
} from "@rakazo/adapters";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { describe, expect, it, vi } from "vitest";
import { mountMcpRoute } from "../bot-access/mcp-route.js";
import { SESSIONLESS_ROUTES } from "../http/sessionless-routes.js";
import { mountMcpClientMetadata } from "./mcp-client-metadata.js";

function cimdApp(webOrigin: string) {
  const app = new Hono();
  app.use(
    "*",
    cors({
      origin: (origin) => (!origin ? webOrigin : origin === webOrigin ? origin : ""),
      credentials: true,
    }),
  );
  mountMcpClientMetadata(app, webOrigin);
  // Mount the authenticated /api/mcp route too to ensure exact path isolation.
  mountMcpRoute(app, {
    authenticate: vi.fn(async () => {
      throw new Error("should not authenticate public CIMD GETs");
    }),
  } as never);
  return app;
}

describe("MCP OAuth client metadata endpoints (CIMD)", () => {
  it("serves separate web and desktop metadata documents for a public HTTPS origin", async () => {
    const origin = "https://app.example.test";
    const app = cimdApp(origin);

    const webResponse = await app.request(MCP_CLIENT_METADATA_PATH);
    expect(webResponse.status).toBe(200);
    expect(webResponse.headers.get("content-type")).toContain("application/json");
    expect(webResponse.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await webResponse.json()).toEqual({
      client_id: `${origin}${MCP_CLIENT_METADATA_PATH}`,
      client_name: "Rakazo",
      client_uri: origin,
      redirect_uris: [`${origin}/mcp/oauth/callback`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });

    const desktopResponse = await app.request(MCP_DESKTOP_CLIENT_METADATA_PATH);
    expect(desktopResponse.status).toBe(200);
    expect(desktopResponse.headers.get("content-type")).toContain("application/json");
    expect(desktopResponse.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await desktopResponse.json()).toEqual({
      client_id: `${origin}${MCP_DESKTOP_CLIENT_METADATA_PATH}`,
      client_name: "Rakazo Desktop",
      client_uri: origin,
      redirect_uris: [MCP_LOOPBACK_REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  it.each([
    "http://app.example.test",
    "https://localhost:5173",
    "https://127.0.0.1:5173",
    "https://[::1]:5173",
    "https://192.168.1.20",
    "https://[fd00::1]",
    "https://rakazo.local",
    "https://rakazo.tail123.ts.net",
    "https://box.home.arpa",
    "https://box.localdomain",
    "https://metadata.google.internal",
    "https://rakazo",
  ])("returns 404 on both endpoints when webOrigin is not public HTTPS (%s)", async (webOrigin) => {
    const app = cimdApp(webOrigin);
    expect((await app.request(MCP_CLIENT_METADATA_PATH)).status).toBe(404);
    expect((await app.request(MCP_DESKTOP_CLIENT_METADATA_PATH)).status).toBe(404);
  });

  it("registers both endpoints as public sessionless routes", () => {
    expect(SESSIONLESS_ROUTES[`GET ${MCP_CLIENT_METADATA_PATH}`]).toBeDefined();
    expect(SESSIONLESS_ROUTES[`GET ${MCP_DESKTOP_CLIENT_METADATA_PATH}`]).toBeDefined();
  });
});
