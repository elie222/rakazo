import { afterEach, describe, expect, it, vi } from "vitest";
import { matchesMcpSession, mcpSessionFingerprint } from "./mcp-session-fingerprint.js";

describe("mcpSessionFingerprint", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retries key generation after a transient generateKey failure", async () => {
    const generateKeySpy = vi
      .spyOn(crypto.subtle, "generateKey")
      .mockRejectedValueOnce(new Error("transient keygen failure"));

    await expect(mcpSessionFingerprint("session-1")).rejects.toThrow("transient keygen failure");

    const signature = await mcpSessionFingerprint("session-1");
    expect(signature.byteLength).toBe(32);
    await expect(matchesMcpSession(signature, "session-1")).resolves.toBe(true);
    expect(generateKeySpy).toHaveBeenCalledTimes(2);
  });
});
