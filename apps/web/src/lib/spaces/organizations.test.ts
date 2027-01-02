import { deferred } from "@rakazo/core/test-async";
import { QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastChatKey, queryClient, spaceQueries, spaceSeedKey } from "../query/query";
import type * as RpcModule from "../query/rpc";
import { clearSpaceSelection, rpc, selectSpace } from "../query/rpc";
import {
  landingSpaceId,
  leaveOrganization,
  organizationMembersQuery,
  organizationsChanged,
  organizationsQuery,
  spaceSettingsScope,
} from "./organizations";

vi.mock("../auth/auth", () => ({ authClient: { $store: { notify: vi.fn() } } }));
vi.mock("../query/rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof RpcModule>()),
  rpc: { organizations: { list: vi.fn() } },
}));

const personal = {
  id: "org-personal",
  name: "Personal",
  defaultSpaceId: "home",
  spaceIds: ["home", "side"],
  canManage: true,
  role: "owner" as const,
  memberCount: 1,
};
const work = {
  id: "org-work",
  name: "Work",
  defaultSpaceId: "work-home",
  spaceIds: ["work-home"],
  canManage: true,
  role: "owner" as const,
  memberCount: 1,
};

let items: Map<string, string>;
beforeEach(() => {
  items = new Map();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
    },
    setTimeout: (run: () => void) => run(),
    dispatchEvent: () => true,
  });
  queryClient.setQueryData(organizationsQuery("user-1").queryKey, {
    activeOrganizationId: personal.id,
    organizations: [personal, work],
  });
});
afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("landing Space", () => {
  it("opens the default Space of an organization never visited on this device", () => {
    expect(landingSpaceId(personal)).toBe("home");
  });

  it("returns to the Space last used in the organization", async () => {
    await leaveOrganization("user-1", "side", "work-home");
    expect(landingSpaceId(personal)).toBe("side");
  });

  it("falls back to the default once the last used Space is gone", async () => {
    await leaveOrganization("user-1", "side", "work-home");
    expect(landingSpaceId({ ...personal, spaceIds: ["home"] })).toBe("home");
  });

  it("is forgotten with the Space selection", async () => {
    await leaveOrganization("user-1", "side", "work-home");
    clearSpaceSelection();
    expect(landingSpaceId(personal)).toBe("home");
  });
});

describe("leaving an organization", () => {
  it("drops the cache of the organization left and keeps the one entered", async () => {
    for (const spaceId of ["home", "side", "work-home"]) {
      queryClient.setQueryData(spaceQueries("user-1", spaceId).me.queryKey(), { spaceId } as never);
    }
    await leaveOrganization("user-1", "home", "work-home");
    expect(queryClient.getQueryData(spaceQueries("user-1", "home").me.queryKey())).toBeUndefined();
    expect(queryClient.getQueryData(spaceQueries("user-1", "side").me.queryKey())).toBeUndefined();
    expect(queryClient.getQueryData(spaceQueries("user-1", "work-home").me.queryKey())).toEqual({
      spaceId: "work-home",
    });
  });

  it("loads the organization list when a link crosses organizations before it is cached", async () => {
    queryClient.removeQueries({ queryKey: organizationsQuery("user-1").queryKey });
    vi.mocked(rpc.organizations.list).mockResolvedValueOnce({
      activeOrganizationId: personal.id,
      organizations: [personal, work],
    });
    queryClient.setQueryData(spaceQueries("user-1", "home").me.queryKey(), {
      spaceId: "home",
    } as never);

    await leaveOrganization("user-1", "side", "work-home");

    expect(landingSpaceId(personal)).toBe("side");
    expect(queryClient.getQueryData(spaceQueries("user-1", "home").me.queryKey())).toBeUndefined();
  });

  it("keeps the cache when the selection is back in that organization before it is dropped", async () => {
    queryClient.setQueryData(spaceQueries("user-1", "home").me.queryKey(), {
      spaceId: "home",
    } as never);
    expect(selectSpace("home")).toBe(true);
    await leaveOrganization("user-1", "home", "work-home");
    expect(queryClient.getQueryData(spaceQueries("user-1", "home").me.queryKey())).toEqual({
      spaceId: "home",
    });
  });

  it("keeps bootstrap seeds and last chats for the departed organization while dropping other queries and null-space cache", async () => {
    queryClient.setQueryData(spaceSeedKey("user-1", "home"), { me: { spaceId: "home" } } as never);
    queryClient.setQueryData(lastChatKey("user-1", "home"), { botId: "bot-1" });
    queryClient.setQueryData(spaceSeedKey("user-1", null), { me: { spaceId: "home" } } as never);
    queryClient.setQueryData(spaceQueries("user-1", "home").me.queryKey(), {
      spaceId: "home",
    } as never);

    await leaveOrganization("user-1", "home", "work-home");

    expect(queryClient.getQueryData(spaceSeedKey("user-1", "home"))).toEqual({
      me: { spaceId: "home" },
    });
    expect(queryClient.getQueryData(lastChatKey("user-1", "home"))).toEqual({ botId: "bot-1" });
    expect(queryClient.getQueryData(spaceSeedKey("user-1", null))).toBeUndefined();
    expect(queryClient.getQueryData(spaceQueries("user-1", "home").me.queryKey())).toBeUndefined();
  });

  it("keeps everything when moving between Spaces of one organization", async () => {
    queryClient.setQueryData(spaceQueries("user-1", "home").me.queryKey(), {
      spaceId: "home",
    } as never);
    await leaveOrganization("user-1", "home", "side");
    expect(queryClient.getQueryData(spaceQueries("user-1", "home").me.queryKey())).toEqual({
      spaceId: "home",
    });
    expect(items.has("rakazo:org-spaces")).toBe(false);
  });
});

describe("an organization signal", () => {
  it("replaces an initial landing Space read that predates the signal", async () => {
    const stale = deferred<string>();
    const query = new QueryObserver(queryClient, {
      queryKey: organizationsQuery("loading").queryKey,
      queryFn: vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue("current"),
    });
    const stop = query.subscribe(() => {});
    try {
      const refresh = organizationsChanged();
      stale.resolve("stale");
      await refresh;
      expect(query.getCurrentResult().data).toBe("current");
    } finally {
      stop();
    }
  });

  it("refreshes organization lists and billing status", async () => {
    const list = organizationsQuery("user-1").queryKey;
    const members = organizationMembersQuery("user-1", "org-work").queryKey;
    const other = spaceQueries("user-1", "home").key();
    const billing = spaceQueries("user-1", "home").billing.status.queryKey();
    for (const key of [list, members, billing, other]) queryClient.setQueryData(key, {});
    await organizationsChanged();
    expect(queryClient.getQueryState(list)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(members)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(billing)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false);
  });
});

it("creates from the organization shown when returning from guest Space settings", () => {
  const home = { id: "home", inboxOrganizationId: personal.id };
  const team = { id: "work-home", inboxOrganizationId: work.id };
  const guest = { id: "shared" };
  const spaces = [home, guest, team];
  const roster = [personal, { ...work, spaceIds: [guest.id, team.id] }];
  expect(spaceSettingsScope(spaces, guest, work.id, team.id, roster)).toEqual({
    spaces: [guest, team],
    creationSpaceId: team.id,
  });
  expect(spaceSettingsScope(spaces, home, work.id, team.id, roster)).toEqual({
    spaces: [home, guest],
    creationSpaceId: home.id,
  });
  expect(
    spaceSettingsScope([guest], guest, work.id, guest.id, roster).creationSpaceId,
  ).toBeUndefined();
});

it("uses the organization roster for older servers without inbox metadata", () => {
  const guest = { id: "shared" };
  const spaces = [guest, { id: "work-home" }];
  expect(
    spaceSettingsScope(spaces, guest, work.id, guest.id, [
      { ...work, spaceIds: [guest.id, "work-home"] },
    ]).creationSpaceId,
  ).toBe("work-home");
});

it("keeps creation in the edited organization when its default Space is paused", () => {
  const paused = { id: "work-home", inboxOrganizationId: work.id, paused: true };
  const other = { id: "work-side", inboxOrganizationId: work.id };
  const home = { id: "home", inboxOrganizationId: personal.id };
  const scope = (spaces: (typeof other)[]) =>
    spaceSettingsScope(spaces, paused, personal.id, home.id, [personal, work]);
  expect(scope([home, paused, other]).creationSpaceId).toBe(other.id);
  expect(scope([home, paused]).creationSpaceId).toBeUndefined();
});

it("uses the owned default when a legacy server has no organization list", () => {
  const home = { id: "home", isDefault: true };
  expect(spaceSettingsScope([home], null, null, home.id, []).creationSpaceId).toBe(home.id);
});
