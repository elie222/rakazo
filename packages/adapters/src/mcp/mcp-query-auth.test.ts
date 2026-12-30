import { describe, expect, it } from "vitest";
import {
  attachMcpQueryCredentials,
  isSensitiveMcpQueryParam,
  redactMcpQueryCredentialNames,
  splitMcpEndpointQueryCredentials,
} from "./mcp-query-auth.js";

describe("isSensitiveMcpQueryParam", () => {
  it("matches credential parameter names case-insensitively", () => {
    expect(isSensitiveMcpQueryParam("key")).toBe(true);
    expect(isSensitiveMcpQueryParam("API_KEY")).toBe(true);
    expect(isSensitiveMcpQueryParam("access_token")).toBe(true);
    expect(isSensitiveMcpQueryParam("region")).toBe(false);
  });
});

describe("splitMcpEndpointQueryCredentials", () => {
  it("strips sensitive parameters while keeping non-sensitive ones", () => {
    const result = splitMcpEndpointQueryCredentials(
      "https://mcp.example.com/server/abc?region=us&key=secret-123&token=tok-456#frag",
    );
    expect(result.endpoint).toBe("https://mcp.example.com/server/abc?region=us");
    expect(result.credentials).toEqual([
      { name: "key", value: "secret-123" },
      { name: "token", value: "tok-456" },
    ]);
  });

  it("leaves endpoints without sensitive query parameters untouched", () => {
    const result = splitMcpEndpointQueryCredentials("https://mcp.example.com/server/abc?v=2");
    expect(result.endpoint).toBe("https://mcp.example.com/server/abc?v=2");
    expect(result.credentials).toEqual([]);
  });
});

describe("attachMcpQueryCredentials", () => {
  it("re-attaches stored query credentials at request time", () => {
    const url = attachMcpQueryCredentials("https://mcp.example.com/server/abc?region=us", [
      { name: "key", value: "secret-123" },
    ]);
    expect(url).toBe("https://mcp.example.com/server/abc?region=us&key=secret-123");
  });

  it("rejects empty credential parameter names", () => {
    expect(() =>
      attachMcpQueryCredentials("https://mcp.example.com/server/abc", [{ name: "  ", value: "x" }]),
    ).toThrow(/must not be empty/);
  });
});

describe("redactMcpQueryCredentialNames", () => {
  it("deduplicates parameter names and never exposes values", () => {
    const redacted = redactMcpQueryCredentialNames([
      { name: "key", value: "secret-1" },
      { name: "key", value: "secret-2" },
      { name: "token", value: "tok-3" },
    ]);
    expect(redacted).toEqual([
      { name: "key", masked: true },
      { name: "token", masked: true },
    ]);
  });
});
