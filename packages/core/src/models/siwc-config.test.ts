import { describe, expect, it } from "vitest";
import { isSiwcLoopbackCallbackUrl, normalizeSiwcHostId } from "./siwc-config.js";

describe("SIWC self-hosted config helpers", () => {
  it("accepts only loopback HTTP callback URLs with an explicit port", () => {
    expect(isSiwcLoopbackCallbackUrl("http://127.0.0.1:1455/callback")).toBe(true);
    expect(isSiwcLoopbackCallbackUrl("http://localhost:3000/auth/cb")).toBe(true);
    expect(isSiwcLoopbackCallbackUrl("http://[::1]:4321/cb")).toBe(true);
    expect(isSiwcLoopbackCallbackUrl("http://127.0.0.1/callback")).toBe(false);
    expect(isSiwcLoopbackCallbackUrl("https://evil.example.com:1455/callback")).toBe(false);
    expect(isSiwcLoopbackCallbackUrl("http://user:pass@127.0.0.1:1455/cb")).toBe(false);
    expect(isSiwcLoopbackCallbackUrl("not-a-url")).toBe(false);
  });

  it("normalizes safe VM host IDs and rejects invalid characters or length", () => {
    expect(normalizeSiwcHostId("  rakazo-vm_01.local  ")).toBe("rakazo-vm_01.local");
    expect(normalizeSiwcHostId("")).toBeNull();
    expect(normalizeSiwcHostId("bad host id")).toBeNull();
    expect(normalizeSiwcHostId("a".repeat(65))).toBeNull();
  });
});
