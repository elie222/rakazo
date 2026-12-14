import type { Actor } from "@autobots/contracts";
import { serverSecretIn } from "@autobots/db";
import { describe, expect, it, vi } from "vitest";
import { createAgentImportServices } from "./agent-import-services.js";

describe("createAgentImportServices mcpCredentialValues", () => {
  it("queries secrets with serverSecretIn so account-scoped secrets for shared MCP servers resolve", async () => {
    const findFirst = vi.fn().mockResolvedValue({
      id: "secret-1",
      ciphertext: "sealed",
    });
    const load = vi.fn().mockResolvedValue(JSON.stringify({ env: { API_KEY: "fake-value" } }));
    const services = createAgentImportServices({
      deps: {
        prisma: { secret: { findFirst } },
        secrets: { load },
      } as unknown as Parameters<typeof createAgentImportServices>[0]["deps"],
      repos: {} as Parameters<typeof createAgentImportServices>[0]["repos"],
      codexCatalog: {} as Parameters<typeof createAgentImportServices>[0]["codexCatalog"],
      verifyModelConnection: vi.fn(),
      botModelValidation: vi.fn(),
      prepareMcpServer: vi.fn(),
      insertMcpServer: vi.fn(),
      announceRoutine: {} as Parameters<typeof createAgentImportServices>[0]["announceRoutine"],
    });
    const actor: Actor = {
      userId: "user-1",
      spaceId: "space-1",
      email: "user@example.test",
      isDeploymentOwner: false,
    };

    const result = await services.mcpCredentialValues(actor, {
      id: "mcp-1",
      secretId: "secret-1",
    });

    expect(findFirst).toHaveBeenCalledWith({
      where: {
        id: "secret-1",
        ...serverSecretIn(actor),
      },
    });
    expect(result).toEqual({ headers: {}, env: { API_KEY: "fake-value" } });
  });
});
