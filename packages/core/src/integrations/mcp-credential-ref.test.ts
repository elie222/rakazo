import { describe, expect, it } from "vitest";
import {
  isCredentialOriginAllowedForMcp,
  sanitizeMcpToolArgumentsForLog,
  validateMcpCredentialRefChoice,
} from "./mcp-credential-ref.js";

describe("MCP credential reference helpers", () => {
  it("enforces mutual exclusivity between credential_ref and raw secret/headers", () => {
    expect(validateMcpCredentialRefChoice({ credentialRef: " example_mcp " })).toEqual({
      ok: true,
      credentialRef: "example_mcp",
    });
    expect(validateMcpCredentialRefChoice({ secret: "raw-token" })).toEqual({
      ok: true,
      credentialRef: null,
    });
    expect(
      validateMcpCredentialRefChoice({ credentialRef: "example_mcp", secret: "raw-token" }).ok,
    ).toBe(false);
    expect(
      validateMcpCredentialRefChoice({
        credentialRef: "example_mcp",
        headers: { Authorization: "Bearer x" },
      }).ok,
    ).toBe(false);
  });

  it("allows injection only on matching HTTPS origins", () => {
    expect(
      isCredentialOriginAllowedForMcp({
        endpoint: "https://mcp.example.com/v1/mcp",
        approvedOrigin: "https://MCP.EXAMPLE.COM",
      }),
    ).toBe(true);
    expect(
      isCredentialOriginAllowedForMcp({
        endpoint: "https://evil.example.com/mcp",
        approvedOrigin: "https://mcp.example.com",
      }),
    ).toBe(false);
    expect(
      isCredentialOriginAllowedForMcp({
        endpoint: "http://mcp.example.com/mcp",
        approvedOrigin: "http://mcp.example.com",
      }),
    ).toBe(false);
    expect(
      isCredentialOriginAllowedForMcp({
        endpoint: "not-a-url",
        approvedOrigin: "https://mcp.example.com",
      }),
    ).toBe(false);
  });

  it("redacts raw secret and header values while preserving credential_ref", () => {
    expect(
      sanitizeMcpToolArgumentsForLog({
        name: "Example",
        credential_ref: "example_mcp",
        secret: "super-secret",
        headers: { Authorization: "Bearer super-secret", "X-Api-Key": "k" },
      }),
    ).toEqual({
      name: "Example",
      credential_ref: "example_mcp",
      secret: "[REDACTED]",
      headers: { Authorization: "[REDACTED]", "X-Api-Key": "[REDACTED]" },
    });
  });
});
