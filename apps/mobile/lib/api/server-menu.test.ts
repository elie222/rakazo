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
  signedInToDefaultServer,
} from "./server-menu";
import type { ParkedAccount } from "./server-sessions";

describe("server menu", () => {
  const titles = { addServer: "Add server…", addAccount: "Add account…" };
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
    const entries = serverMenuEntries("https://new.example.org", saved, {
      currentHeaders: { "x-b": "2" },
    });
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
    const actions = serverMenuActions("https://rakazo.example.com", entries, organizations, titles);
    expect(actions[0]?.subactions?.map((a) => [a.title, a.state])).toEqual([
      ["rakazo.example.com", "on"],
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
      apiBase: "https://rakazo.example.com",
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
      hasPerServerSession: (apiBase) => apiBase === "https://rakazo.example.com",
    });
    expect(actions[0]?.subactions?.map((a) => a.title)).toContain("rakazo.example.com");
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
      ["home@example.com on rakazo.example.com", "off"],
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

  it("leaves out the default server for a self-hoster who never signed in there", () => {
    const listsDefault = signedInToDefaultServer([], () => false);
    const listed = (current: string) =>
      serverMenuEntries(current, saved, { listsDefault }).map((entry) => entry.apiBase);
    expect(listsDefault).toBe(false);
    expect(listed("https://other.example.net")).toEqual([
      "https://other.example.net",
      "https://rakazo.example.com",
    ]);
    expect(listed(defaultApiBase())).toEqual([
      defaultApiBase(),
      "https://rakazo.example.com",
      "https://other.example.net",
    ]);
  });

  it("offers the default server once the device keeps a session there", () => {
    expect(signedInToDefaultServer([], (apiBase) => apiBase === defaultApiBase())).toBe(true);
    expect(signedInToDefaultServer(parked.slice(0, 1), () => false)).toBe(true);
    expect(signedInToDefaultServer(parked.slice(1), () => false)).toBe(false);
  });

  it("resolves the default server as a switch target without stored headers", () => {
    expect(serverMenuTarget(defaultApiBase(), saved)).toEqual({
      apiBase: defaultApiBase(),
      headers: {},
    });
  });
});
