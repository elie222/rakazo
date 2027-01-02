import type { Connection, ConnectionCatalogItem } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  isGoogleOnboardingSlug,
  nextOnboardingApp,
  pickOnboardingApps,
} from "./onboarding-apps.js";

function catalogItem(slug: string, name: string, connected = false): ConnectionCatalogItem {
  return {
    connectorId: "composio",
    slug,
    name,
    connected,
    noAuth: false,
    logo: null,
  };
}

function connectionRow(provider: string, status: Connection["status"]): Connection {
  return {
    id: `conn-${provider}`,
    connectorId: "composio",
    provider,
    displayName: provider,
    status,
    capabilities: [],
    createdAt: "2027-01-01T00:00:00.000Z",
  };
}

describe("pickOnboardingApps", () => {
  it("picks featured apps in priority order and skips unconfigured ones", () => {
    const catalog = [
      catalogItem("slack", "Slack"),
      catalogItem("notion", "Notion"),
      catalogItem("gmail", "Gmail"),
      catalogItem("github", "GitHub"),
    ];
    const picked = pickOnboardingApps(catalog, [connectionRow("gmail", "connected")]);

    expect(picked.map((entry) => [entry.slug, entry.connected])).toEqual([
      ["gmail", true],
      ["github", false],
      ["notion", false],
    ]);
    expect(nextOnboardingApp(picked)?.slug).toBe("github");
  });

  it("returns null from nextOnboardingApp once all featured apps are connected", () => {
    const catalog = [catalogItem("gmail", "Gmail", true)];
    const picked = pickOnboardingApps(catalog, []);
    expect(nextOnboardingApp(picked)).toBeNull();
  });

  it("recognizes Google apps that show granular scope checkboxes", () => {
    expect(isGoogleOnboardingSlug("gmail")).toBe(true);
    expect(isGoogleOnboardingSlug("googlecalendar")).toBe(true);
    expect(isGoogleOnboardingSlug("googledrive")).toBe(true);
    expect(isGoogleOnboardingSlug("github")).toBe(false);
    expect(isGoogleOnboardingSlug("notion")).toBe(false);
  });
});
