import { describe, expect, it } from "vitest";
import { navLinkSandbox, parseNavLinks } from "./nav-links.js";

describe("parseNavLinks", () => {
  it("is empty when unset", () => {
    expect(parseNavLinks(undefined)).toEqual([]);
    expect(parseNavLinks("  ")).toEqual([]);
  });

  it("parses same-origin links and keeps them untrusted by default", () => {
    expect(
      parseNavLinks(
        JSON.stringify([
          { id: "clients", label: "Clients", path: "/ext/clients/" },
          { id: "approvals", label: "Approvals", path: "/ext/approvals/?view=open", trusted: true },
        ]),
      ),
    ).toEqual([
      {
        id: "clients",
        label: "Clients",
        path: "/ext/clients/",
        trusted: false,
        adminOnly: false,
        newTab: false,
      },
      {
        id: "approvals",
        label: "Approvals",
        path: "/ext/approvals/?view=open",
        trusted: true,
        adminOnly: false,
        newTab: false,
      },
    ]);
  });

  it("parses admin-only and new-tab links", () => {
    expect(
      parseNavLinks(
        JSON.stringify([
          {
            id: "console",
            label: "Console",
            path: "/ext/console/",
            trusted: true,
            adminOnly: true,
            newTab: true,
          },
        ]),
      ),
    ).toEqual([
      {
        id: "console",
        label: "Console",
        path: "/ext/console/",
        trusted: true,
        adminOnly: true,
        newTab: true,
      },
    ]);
    expect(() =>
      parseNavLinks(JSON.stringify([{ id: "x", label: "X", path: "/x", newTab: "yes" }])),
    ).toThrow("RAKAZO_NAV_LINKS");
  });

  it("refuses a new-tab link that is not trusted, because a tab has no sandbox", () => {
    const link = { id: "x", label: "X", path: "/x", newTab: true };
    for (const untrusted of [link, { ...link, trusted: false }]) {
      expect(() => parseNavLinks(JSON.stringify([untrusted]))).toThrow(
        'Invalid RAKAZO_NAV_LINKS: 0.newTab: needs "trusted": true',
      );
    }
  });

  it.each([
    "https://example.com/",
    "//example.com/",
    "/\\example.com",
    "javascript:alert(1)",
    "ext/clients",
    "/app",
    "/app/board",
    "/api/me",
    "/rpc/me",
    "/novnc/",
    "/health",
    "/ext/../api/me",
    // Proxies match these prefixes case-insensitively and after decoding.
    "/API/me",
    "/Api/me",
    "/%61pi/me",
    "/api%2Fme",
    "/ext/..%2fapi/me",
    "/api/%2f..",
    "/API/%2F..%2Fext",
    "/%2fapi/me",
    "/%2Fapi/me",
    "/%5capi/me",
    "/%2f/api/me",
    "/%2f%2fevil.com/x",
    "/ext/..%2f%2fapi/me",
    "/%09api/me",
    "/%0aapi/me",
    "/ext/%E0%A4%A",
  ])("rejects the path %s", (path) => {
    expect(() => parseNavLinks(JSON.stringify([{ id: "x", label: "X", path }]))).toThrow(
      "RAKAZO_NAV_LINKS",
    );
  });

  it.each([
    ["malformed JSON", "[{"],
    ["a non-array", JSON.stringify({ id: "x", label: "X", path: "/x" })],
    ["a bad id", JSON.stringify([{ id: "Clients", label: "X", path: "/x" }])],
    ["an empty label", JSON.stringify([{ id: "x", label: " ", path: "/x" }])],
    ["an unknown field", JSON.stringify([{ id: "x", label: "X", path: "/x", icon: "users" }])],
    [
      "duplicate ids",
      JSON.stringify([
        { id: "x", label: "X", path: "/x" },
        { id: "x", label: "Y", path: "/y" },
      ]),
    ],
  ])("rejects %s", (_name, value) => {
    expect(() => parseNavLinks(value)).toThrow("RAKAZO_NAV_LINKS");
  });
});

describe("navLinkSandbox", () => {
  it("keeps encoded paths outside the app's own routes", () => {
    for (const path of [
      "/ext/caf%C3%A9/",
      "/ext/client%20portal/",
      "/ext/trailing%20",
      "/Ext/Clients/",
      "/apiary/",
    ]) {
      expect(parseNavLinks(JSON.stringify([{ id: "x", label: "X", path }]))[0]?.path).toBe(path);
    }
  });

  it("grants the page its origin only when trusted", () => {
    expect(navLinkSandbox({ trusted: false })).not.toContain("allow-same-origin");
    expect(navLinkSandbox({ trusted: true })).toContain("allow-same-origin");
    for (const trusted of [false, true])
      expect(navLinkSandbox({ trusted })).not.toContain("allow-top-navigation");
  });
});
