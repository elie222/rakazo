import { describe, expect, it } from "vitest";
import { defaultApiBase, displaySavedServer } from "./endpoint";
import type { SavedServer } from "./saved-servers";
import {
  ACCOUNT_ACTION_PREFIX,
  accountFromAction,
  accountToDropForNew,
  otherAccounts,
  serverMenuActions,
  serverMenuEntries,
  serverMenuTarget,
  showsServerTitle,
} from "./server-menu";
import type { ParkedAccount } from "./server-sessions";

describe("server menu", () => {
  const titles = { addServer: "Add server…", addAccount: "Add account…" };
  const saved: SavedServer[] = [
    { apiBase: "https://autobots.example.com", headers: {} },
    { apiBase: "https://other.example.net", headers: { "x-a": "1" } },
  ];

  it("puts the current server first and lists the rest once", () => {
    expect(serverMenuEntries("https://other.example.net", saved).map((s) => s.apiBase)).toEqual([
      "https://other.example.net",
      "https://autobots.example.com",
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
    const entries = serverMenuEntries("https://autobots.example.com", saved);
    const organizations = [{ id: "organization:o1", title: "Team", state: "on" as const }];
    const actions = serverMenuActions(
      "https://autobots.example.com",
      entries,
      organizations,
      titles,
    );
    expect(actions[0]?.subactions?.map((a) => [a.title, a.state])).toEqual([
      ["autobots.example.com", "on"],
      ["other.example.net", "off"],
      [displaySavedServer(defaultApiBase()), "off"],
    ]);
    expect(actions[1]?.subactions).toEqual(organizations);
    expect(actions.slice(2)).toMatchObject([
      { id: "add-account", title: "Add account…" },
      { id: "add-server", title: "Add server…" },
    ]);
  });

  const me = { userId: "u1", email: "me@example.com" };
  const parked: ParkedAccount[] = [
    { apiBase: defaultApiBase(), userId: "u2", email: "work@example.com", headers: {}, leftAt: 2 },
    {
      apiBase: "https://autobots.example.com",
      userId: "u3",
      email: "home@example.com",
      headers: {},
      leftAt: 1,
    },
  ];

  it("keeps a server row for a session kept per server beside an account parked there", () => {
    const current = defaultApiBase();
    const actions = serverMenuActions(current, serverMenuEntries(current, saved), [], titles, {
      current: me,
      others: otherAccounts(current, me, parked),
      hasPerServerSession: (apiBase) => apiBase === "https://autobots.example.com",
    });
    expect(actions[0]?.subactions?.map((a) => a.title)).toContain("autobots.example.com");
  });

  it("lists signed-in accounts in place of their servers, with the server when not the default", () => {
    const current = defaultApiBase();
    const others = otherAccounts(current, me, parked);
    expect(showsServerTitle(current, serverMenuEntries(current, []), others)).toBe(true);
    const actions = serverMenuActions(current, serverMenuEntries(current, saved), [], titles, {
      current: me,
      others,
    });
    expect(actions[0]?.subactions?.map((a) => [a.title, a.state])).toEqual([
      ["me@example.com", "on"],
      ["work@example.com", "off"],
      ["home@example.com on autobots.example.com", "off"],
      ["other.example.net", "off"],
    ]);
    const id = actions[0]?.subactions?.[2]?.id ?? "";
    expect(id.startsWith(ACCOUNT_ACTION_PREFIX)).toBe(true);
    expect(accountFromAction(id, parked)).toBe(parked[1]);
  });

  it("does not count a parked copy of the account in use as another account", () => {
    const stale = { ...me, apiBase: defaultApiBase(), headers: {}, leftAt: 3 };
    expect(otherAccounts(defaultApiBase(), me, [stale, ...parked])).toEqual(parked);
  });

  it("signs out of the account used longest ago only once the device is full", () => {
    const many = Array.from({ length: 9 }, (_, index) => ({
      apiBase: defaultApiBase(),
      userId: `u${index}`,
      email: `${index}@example.com`,
      headers: {},
      leftAt: 9 - index,
    }));
    expect(accountToDropForNew(many.slice(0, 8))).toBeUndefined();
    expect(accountToDropForNew(many)).toBe(many[8]);
  });

  it("resolves the default server as a switch target without stored headers", () => {
    expect(serverMenuTarget(defaultApiBase(), saved)).toEqual({
      apiBase: defaultApiBase(),
      headers: {},
    });
  });
});
