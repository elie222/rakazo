import { BrowserEgressHost } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { connectBrowserEgressDestination } from "./browser-egress-destination.js";

describe("paired-browser destinations", () => {
  it.each([
    "*.example.com",
    "https://example.com",
    "example.com:80",
    "localhost",
    "box.local",
    "metadata.goog",
    "127.0.0.1",
    "[::1]",
    "www.example.com.",
  ])("refuses a non-exact public hostname %s", (hostname) => {
    expect(BrowserEgressHost.safeParse(hostname).success).toBe(false);
  });

  it("canonicalizes the user-entered hostname", () => {
    expect(BrowserEgressHost.parse(" WWW.Example.COM ")).toBe("www.example.com");
  });

  it("rejects the whole DNS answer when any address is non-public", async () => {
    await expect(
      connectBrowserEgressDestination(
        "www.example.com",
        new Set(["www.example.com"]),
        new AbortController().signal,
        async () => [
          { address: "8.8.8.8", family: 4 },
          { address: "::ffff:7f00:1", family: 6 },
        ],
      ),
    ).rejects.toThrow("Site address is not public");
  });

  it.each([
    { address: "192.0.2.1", family: 4 },
    { address: "::ffff:203.0.113.12", family: 6 },
    { address: "2001:db8::1", family: 6 },
    { address: "3fff:fff::1", family: 6 },
  ])("rejects documentation address $address before dialing", async (address) => {
    await expect(
      connectBrowserEgressDestination(
        "www.example.com",
        new Set(["www.example.com"]),
        new AbortController().signal,
        async () => [address],
      ),
    ).rejects.toThrow("Site address is not public");
  });

  it("allows any public hostname when approvedHosts is empty, while still blocking private IPs", async () => {
    await expect(
      connectBrowserEgressDestination(
        "any-public-site.example",
        new Set(),
        new AbortController().signal,
        async () => [{ address: "192.168.1.1", family: 4 }],
      ),
    ).rejects.toThrow("Site address is not public");
  });
});
