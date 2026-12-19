import type { IngressProvider } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { webhooksCheck } from "./webhooks-commands.js";

const provider = (published: boolean): IngressProvider => ({
  publicOrigin: "https://hooks.example.test",
  describe: () => ({ id: "manual", label: "Your own tunnel", canUnpublish: false }),
  publish: async () => {},
  unpublish: async () => {},
  status: async () => (published ? { published: true } : { published: false, reason: "down" }),
});
const signal = new AbortController().signal;
const answering =
  (webhook: number, other: number, webhookBody = ""): typeof fetch =>
  async (input) => {
    const isWebhook = String(input).includes("/webhook");
    return new Response(isWebhook && webhookBody ? webhookBody : null, {
      status: isWebhook ? webhook : other,
    });
  };

describe("webhooksCheck", () => {
  it("passes when a webhook reaches the app and anything else is refused", async () => {
    const result = await webhooksCheck(provider(true), signal, answering(401, 404));
    expect(result.text).toBe(
      [
        "https://hooks.example.test",
        "Provider: manual, published",
        "Webhook route: reaches this instance",
        "Other paths: refused",
      ].join("\n"),
    );
  });

  it("passes when the app answers the probe with its own flood limit instead", async () => {
    const result = await webhooksCheck(
      provider(true),
      signal,
      answering(429, 404, '{"error":"Too many requests"}'),
    );
    expect(result.text).toContain("Webhook route: reaches this instance");
  });

  it("does not take a proxy's own 429 for the app answering", async () => {
    await expect(
      webhooksCheck(provider(true), signal, answering(429, 404, "<html>Too Many Requests</html>")),
    ).rejects.toThrow("did not reach it (429)");
  });

  it("fails when the address exposes more than the inbound routes", async () => {
    await expect(webhooksCheck(provider(true), signal, answering(401, 200))).rejects.toThrow(
      "Other paths: not refused (200)",
    );
  });

  it("fails when nothing answers", async () => {
    const down: typeof fetch = async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    };
    await expect(webhooksCheck(provider(false), signal, down)).rejects.toThrow(
      "not published (down)",
    );
  });
});
