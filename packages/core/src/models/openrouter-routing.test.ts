import { describe, expect, it } from "vitest";
import {
  buildOpenRouterProviderRouting,
  DEFAULT_OPENROUTER_BASE_URL,
  normalizeOpenRouterBaseUrl,
} from "./openrouter-routing.js";

describe("OpenRouter routing helpers", () => {
  it("normalizes default and regional HTTPS base URLs and rejects insecure values", () => {
    expect(normalizeOpenRouterBaseUrl(undefined)).toBe(DEFAULT_OPENROUTER_BASE_URL);
    expect(normalizeOpenRouterBaseUrl("   ")).toBe(DEFAULT_OPENROUTER_BASE_URL);
    expect(normalizeOpenRouterBaseUrl("https://eu.openrouter.com/api/v1/")).toBe(
      "https://eu.openrouter.com/api/v1",
    );
    expect(normalizeOpenRouterBaseUrl("http://openrouter.ai/api/v1")).toBeNull();
    expect(normalizeOpenRouterBaseUrl("not-a-url")).toBeNull();
  });

  it("omits provider routing when unset and encodes ZDR/data-collection options", () => {
    expect(buildOpenRouterProviderRouting({})).toBeUndefined();
    expect(
      buildOpenRouterProviderRouting({
        zdr: true,
        allowFallbacks: false,
        dataCollection: "deny",
      }),
    ).toEqual({
      zdr: true,
      allow_fallbacks: false,
      data_collection: "deny",
    });
  });
});
