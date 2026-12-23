import type { Actor } from "@rakazo/contracts";
import { serverSecretIn } from "@rakazo/db";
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

  it("writeWorkspaceFiles strictly confines team computer files to bots/<botId>/ and skips credentials", async () => {
    const homeWriteFile = vi.fn().mockResolvedValue(undefined);
    const sandboxWriteFile = vi.fn().mockResolvedValue(undefined);
    const getBot = vi.fn().mockResolvedValue({
      id: "bot-42",
      computer: {
        id: "comp-1",
        homeKey: "team-home",
        scope: "team",
        state: "stopped",
        providerRef: null,
      },
    });
    const services = createAgentImportServices({
      deps: {
        prisma: {},
        home: { writeFile: homeWriteFile },
        sandbox: { writeFile: sandboxWriteFile },
      } as unknown as Parameters<typeof createAgentImportServices>[0]["deps"],
      repos: { getBot } as unknown as Parameters<typeof createAgentImportServices>[0]["repos"],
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

    await services.writeWorkspaceFiles?.(actor, "bot-42", [
      { path: "docs/runbook.md", content: "# Runbook" },
      // Even a path starting with "shared/" stays inside bots/bot-42/!
      { path: "shared/notes.md", content: "Isolated copy" },
      // Credentials and traversal are never written.
      { path: ".env", content: "OPENAI_API_KEY=sk-proj-fake1234567890abcdef" },
      { path: "../other.md", content: "escape" },
      { path: "token.txt", content: "ghp_1234567890abcdefghijklmnopqrstuvwxyz" },
    ]);

    expect(homeWriteFile).toHaveBeenCalledTimes(2);
    expect(homeWriteFile).toHaveBeenNthCalledWith(
      1,
      "team-home",
      "bots/bot-42/docs/runbook.md",
      "# Runbook",
      expect.anything(),
    );
    expect(homeWriteFile).toHaveBeenNthCalledWith(
      2,
      "team-home",
      "bots/bot-42/shared/notes.md",
      "Isolated copy",
      expect.anything(),
    );
    expect(sandboxWriteFile).not.toHaveBeenCalled();
  });
});
