import { afterEach, describe, expect, it, vi } from "vitest";
import { spaceMemoryConnection } from "../memory/memory-provider-factory.js";
import { aiRecipient } from "./ai-consent.js";

afterEach(() => vi.unstubAllGlobals());

describe("mobile AI recipient disclosure", () => {
  it("identifies both gateways without querying or changing their routing", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const provider of ["openrouter", "vercel-ai-gateway"]) {
      const recipient = aiRecipient({ provider, use: "model" });
      expect(recipient?.detail).toBe("Forwards to model providers");
      expect(recipient?.privacyUrl).toBeTruthy();
      expect(recipient).not.toHaveProperty("payloadFields");
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it("adds no detail for direct providers", () => {
    expect(aiRecipient({ provider: "openai", use: "model" })?.detail).toBe("");
  });
  it("supports custom endpoints without exposing secrets or inventing a provider policy", () => {
    const recipient = aiRecipient({
      provider: "openai-compatible",
      use: "model",
      baseUrl: "https://user:password@example.com/private?token=secret",
    })!;
    expect(recipient.name).toContain("https://example.com");
    expect(JSON.stringify(recipient)).not.toMatch(/password|private|token|secret/);
    expect(recipient.privacyUrl).toBeUndefined();
    expect(
      aiRecipient({
        provider: "openai-compatible",
        use: "model",
        baseUrl: "https://example.com/other",
      })?.key,
    ).not.toBe(recipient.key);
  });
  it("supports local models without a hosted dependency", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(
      aiRecipient({ provider: "local", use: "model", baseUrl: "http://127.0.0.1:11434/v1" })?.name,
    ).toContain("http://127.0.0.1:11434");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("treats each Mnemosyne server as its own memory recipient", () => {
    const recipient = (endpoint: string) => {
      const { provider, settings } = spaceMemoryConnection(
        {
          provider: "mnemosyne",
          settings: { endpoint },
          defaultMemoryScope: "isolated",
          secret: { id: "s", ciphertext: "c" },
        },
        { load: vi.fn() },
      );
      return aiRecipient({ provider, use: "memory", baseUrl: settings.baseUrl });
    };
    const first = recipient("https://one.example.com/mcp")!;
    expect(first.name).toContain("https://one.example.com");
    expect(first.key).not.toBe(recipient("https://two.example.com/mcp")!.key);
  });
});
