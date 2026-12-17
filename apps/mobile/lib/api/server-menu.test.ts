import { describe, expect, it } from "vitest";
import { defaultApiBase, displaySavedServer } from "./endpoint";
import type { SavedServer } from "./saved-servers";
import {
  ACCOUNT_ACTION_PREFIX,
  accountFromAction,
  accountSwitchActions,
  accountToDropForNew,
  otherAccounts,
  REMOVE_SERVER_PREFIX,
  serverMenuActions,
  serverMenuEntries,
  serverMenuTarget,
  showsServerRow,
} from "./server-menu";
import type { ParkedAccount } from "./server-sessions";

describe("server menu", () => {
  const titles = { addServer: "Add server…", removeServer: "Remove server" };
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

  it("hides the server row on the default server when no other server is saved", () => {
    const current = defaultApiBase();
    expect(showsServerRow(current, serverMenuEntries(current, []))).toBe(false);
    expect(showsServerRow(current, serverMenuEntries(current, saved))).toBe(true);
    expect(showsServerRow("https://rakazo.example.com", [])).toBe(true);
  });

  it("checks the current server and ends with Add server", () => {
    const entries = serverMenuEntries("https://rakazo.example.com", saved);
    const actions = serverMenuActions("https://rakazo.example.com", entries, titles);
    expect(actions[0]?.subactions?.map((a) => [a.title, a.state])).toEqual([
      ["rakazo.example.com", "on"],
      ["other.example.net", "off"],
      [displaySavedServer(defaultApiBase()), "off"],
    ]);
    expect(actions.slice(1)).toMatchObject([
      { id: "add-server", title: "Add server…" },
      { id: "remove-servers", title: "Remove server" },
    ]);
  });

  it("offers removing saved servers other than the one in use and the default", () => {
    const current = "https://rakazo.example.com";
    const actions = serverMenuActions(current, serverMenuEntries(current, saved), titles);
    expect(actions.find((action) => action.id === "remove-servers")?.subactions).toEqual([
      {
        id: `${REMOVE_SERVER_PREFIX}https://other.example.net`,
        title: "other.example.net",
        attributes: { destructive: true },
      },
    ]);
    const alone = serverMenuActions(current, serverMenuEntries(current, saved.slice(0, 1)), titles);
    expect(alone.map((action) => action.id)).not.toContain("remove-servers");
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

  it("lists parked accounts with their server when not the default", () => {
    const others = otherAccounts(defaultApiBase(), me, parked);
    const actions = accountSwitchActions(others);
    expect(actions.map((a) => [a.title, a.state])).toEqual([
      ["work@example.com", "off"],
      ["home@example.com on rakazo.example.com", "off"],
    ]);
    const id = actions[1]?.id ?? "";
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
