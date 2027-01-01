import { describe, expect, it } from "vitest";
import { mcpDefaultClientSaveInput } from "./McpDefaultClientsSettings";

const draft = {
  issuer: " https://auth.example.test ",
  clientId: " fake-client ",
  clientSecret: "",
  servers: "https://mcp.example.test/mcp",
  scope: "",
  authorizationParams: "",
};

describe("mcpDefaultClientSaveInput", () => {
  it("does not send a whitespace-only client secret", () => {
    expect(mcpDefaultClientSaveInput({ ...draft, clientSecret: "        " }).clientSecret).toBe(
      undefined,
    );
    expect(mcpDefaultClientSaveInput({ ...draft, clientSecret: "   " }).clientSecret).toBe(
      undefined,
    );
    expect(mcpDefaultClientSaveInput({ ...draft, clientSecret: "\t\n  " }).clientSecret).toBe(
      undefined,
    );
  });

  it("omits an empty client secret and sends a non-blank one as typed", () => {
    expect(mcpDefaultClientSaveInput(draft).clientSecret).toBeUndefined();
    expect(
      mcpDefaultClientSaveInput({ ...draft, clientSecret: "  new-secret  " }).clientSecret,
    ).toBe("  new-secret  ");
  });
});
