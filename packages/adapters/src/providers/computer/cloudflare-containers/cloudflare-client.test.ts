import { describe, expect, it } from "vitest";
import { CloudflareWorkerClient } from "./cloudflare-client.js";

describe("CloudflareWorkerClient", () => {
  it("rejects a command cancelled before it starts without opening a connection", async () => {
    const client = new CloudflareWorkerClient("https://127.0.0.1:1", "token");
    const signal = AbortSignal.abort(new Error("cancelled"));
    await expect(
      client.exec("rakazo-box", ["true"], { signal, stdout: () => undefined, stderr: () => {} }),
    ).rejects.toThrow("cancelled");
    // A socket given up while connecting reports its error a tick later, as an uncaught exception.
    await new Promise((resolve) => setImmediate(resolve));
  });
});
