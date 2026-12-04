import { describe, expect, it } from "vitest";
import { defaultApiBase, displaySavedServer } from "./endpoint";
import type { SavedServer } from "./saved-servers";
import {
  serverMenuActions,
  serverMenuEntries,
  serverMenuTarget,
  showsServerTitle,
} from "./server-menu";

describe("server menu", () => {
  const saved: SavedServer[] = [
    { apiBase: "https://rakazo.example.com", headers: {} },
    { apiBase: "https://other.example.net", headers: { "x-a": "1" } },
  ];

  it("puts the current server first and lists the rest once", () => {
    expect(serverMenuEntries("https://other.example.net", saved).map((s) => s.apiBase)).toEqual([
      "https://other.example.net",
      "https://rakazo.example.com",
      defaultApiBase(),
    ]);
  });

  it("lists a current server that is not saved yet", () => {
    const entries = serverMenuEntries("https://new.example.org", saved, { "x-b": "2" });
    expect(entries[0]).toEqual({ apiBase: "https://new.example.org", headers: { "x-b": "2" } });
    expect(entries).toHaveLength(4);
  });

  it("keeps the organization title for someone on the default server alone", () => {
    const current = defaultApiBase();
    expect(showsServerTitle(current, serverMenuEntries(current, []))).toBe(false);
    expect(showsServerTitle(current, serverMenuEntries(current, saved))).toBe(true);
  });

  it("checks the current server, keeps organizations, and ends with Add server", () => {
    const entries = serverMenuEntries("https://rakazo.example.com", saved);
    const organizations = [{ id: "organization:o1", title: "Team", state: "on" as const }];
    const actions = serverMenuActions(
      "https://rakazo.example.com",
      entries,
      organizations,
      "Add server…",
    );
    expect(actions[0]?.subactions?.map((a) => [a.title, a.state])).toEqual([
      ["rakazo.example.com", "on"],
      ["other.example.net", "off"],
      [displaySavedServer(defaultApiBase()), "off"],
    ]);
    expect(actions[1]?.subactions).toEqual(organizations);
    expect(actions[2]).toMatchObject({ id: "add-server", title: "Add server…" });
  });

  it("resolves the default server as a switch target without stored headers", () => {
    expect(serverMenuTarget(defaultApiBase(), saved)).toEqual({
      apiBase: defaultApiBase(),
      headers: {},
    });
  });
});
