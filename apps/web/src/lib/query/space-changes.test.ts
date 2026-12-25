import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

vi.mock("./query", () => ({ queryClient: new QueryClient() }));

import { GLOBAL_LOCAL_RESOURCES_KEY } from "../computers/local-resources";
import { isReadChangeKind, refreshOnboardingChecklist, spaceChanged } from "./space-changes";

const key = (...procedure: string[]) => [
  ["user:user-1", "space:space-1", ...procedure],
  { type: "query" },
];

it("refreshes only an open inventory when its counts change", async () => {
  const client = new QueryClient();
  const queryKey = key("organizations", "integrations");
  client.setQueryData(queryKey, []);
  const observer = new QueryObserver(client, {
    queryKey,
    staleTime: Infinity,
    queryFn: async () => [{ name: "Slack" }],
  });
  const unsubscribe = observer.subscribe(() => {});
  const billing = key("billing", "status");
  client.setQueryData(billing, {});
  await spaceChanged("integrationInventory", client);
  expect(client.getQueryState(billing)?.isInvalidated).toBe(false);
  expect(observer.getCurrentResult().data).toEqual([{ name: "Slack" }]);
  unsubscribe();
  client.clear();
});

it("marks only the reads a change kind covers as stale", async () => {
  const client = new QueryClient();
  const keys = {
    runs: key("runs", "list"),
    history: key("routines", "history"),
    usage: key("usage", "breakdown"),
    generation: key("botAvatars", "generation"),
    routines: key("routines", "list"),
    routineMentions: key("routines", "listForMentions"),
    bots: key("bots", "list"),
  };
  for (const queryKey of Object.values(keys)) client.setQueryData(queryKey, []);
  const invalidated = () =>
    Object.entries(keys)
      .filter(([, queryKey]) => client.getQueryState(queryKey)?.isInvalidated)
      .map(([name]) => name);

  await spaceChanged("runs", client);
  expect(invalidated()).toEqual(["runs", "history", "usage"]);
  await spaceChanged("routines", client);
  expect(invalidated()).toEqual(["runs", "history", "usage", "routines", "routineMentions"]);
  await spaceChanged("capabilities", client);
  expect(invalidated()).toEqual([
    "runs",
    "history",
    "usage",
    "generation",
    "routines",
    "routineMentions",
  ]);
});

it("marks applied main-role reads stale after a preferences signal, but not scoped ones", async () => {
  const client = new QueryClient();
  const role = (input: Record<string, unknown>) => [
    ["user:user-1", "space:space-1", "models", "role"],
    { type: "query", input },
  ];
  const applied = role({ role: "main", expectedUserId: "user-1" });
  const scoped = role({ role: "main", expectedUserId: "user-1", scope: "account" });
  const bots = key("bots", "list");
  const generation = key("botAvatars", "generation");
  for (const queryKey of [applied, scoped, bots, generation]) client.setQueryData(queryKey, {});

  await spaceChanged("preferences", client);

  expect(client.getQueryState(applied)?.isInvalidated).toBe(true);
  expect(client.getQueryState(generation)?.isInvalidated).toBe(true);
  expect(client.getQueryState(scoped)?.isInvalidated).toBe(false);
  expect(client.getQueryState(bots)?.isInvalidated).toBe(false);
});

it("marks the MCP server list and Space access stale after a capabilities signal", async () => {
  const client = new QueryClient();
  const servers = key("mcp", "servers", "list");
  const access = key("mcp", "servers", "spaceAccess");
  client.setQueryData(access, {});
  const tools = key("mcp", "servers", "tools");
  client.setQueryData(servers, []);
  client.setQueryData(tools, []);

  await spaceChanged("capabilities", client);

  expect(client.getQueryState(servers)?.isInvalidated).toBe(true);
  expect(client.getQueryState(access)?.isInvalidated).toBe(true);
  expect(client.getQueryState(tools)?.isInvalidated).toBe(false);
});

it("marks the vault and the credential provider reads stale after a vault signal", async () => {
  const client = new QueryClient();
  const vault = key("vault", "list");
  const providers = [["user:user-1", "space:space-1"], {}, "credential-providers", "status"];
  const bots = key("bots", "list");
  for (const queryKey of [vault, providers, bots]) client.setQueryData(queryKey, []);

  await spaceChanged("vault", client);

  expect(client.getQueryState(vault)?.isInvalidated).toBe(true);
  expect(client.getQueryState(providers)?.isInvalidated).toBe(true);
  expect(client.getQueryState(bots)?.isInvalidated).toBe(false);
});

it("invalidates memory settings, notes, budgets and suggestions after a memory change", async () => {
  const client = new QueryClient();
  const reads = [
    key("memory", "providerConfig"),
    key("memory", "list"),
    key("memory", "budget"),
    key("memory", "suggestions"),
  ];
  const unrelated = key("bots", "list");
  for (const queryKey of [...reads, unrelated]) client.setQueryData(queryKey, []);

  await spaceChanged("memory", client);

  expect(reads.every((queryKey) => client.getQueryState(queryKey)?.isInvalidated)).toBe(true);
  expect(client.getQueryState(unrelated)?.isInvalidated).toBe(false);
});

it("marks only local resource reads and the global desktop query stale after a localResources signal", async () => {
  const client = new QueryClient();
  const bot = key("computer", "localResources");
  const global = [...GLOBAL_LOCAL_RESOURCES_KEY];
  const preferences = key("models", "list");
  for (const queryKey of [bot, global, preferences]) client.setQueryData(queryKey, {});

  await spaceChanged("localResources", client);

  expect(client.getQueryState(bot)?.isInvalidated).toBe(true);
  expect(client.getQueryState(global)?.isInvalidated).toBe(true);
  expect(client.getQueryState(preferences)?.isInvalidated).toBe(false);
});

it("knows which frames are read changes", () => {
  expect(isReadChangeKind("runs")).toBe(true);
  expect(isReadChangeKind("routines")).toBe(true);
  expect(isReadChangeKind("localResources")).toBe(true);
  expect(isReadChangeKind("computerUpdates")).toBe(false);
  expect(isReadChangeKind("toString")).toBe(false);
});

it("re-reads a completed run when its signal arrives during the first Activity read", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const first = deferred<string[]>();
  const read = vi
    .fn()
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValue(["completed"]);
  const queryKey = key("runs", "list");
  const observer = new QueryObserver(client, { queryKey, queryFn: read });
  const stop = observer.subscribe(() => {});
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    const changed = spaceChanged("runs", client);
    first.resolve(["running"]);
    await changed;
    await vi.waitFor(() => expect(client.getQueryData(queryKey)).toEqual(["completed"]));
  } finally {
    stop();
    client.clear();
  }
});

it("lets a Space policy read in flight finish, then reads the policy again", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const first = deferred<{ model: null }>();
  const read = vi
    .fn()
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValue({ model: "locked" });
  const queryKey = key("spacePolicy", "get");
  const observer = new QueryObserver(client, { queryKey, queryFn: read });
  const stop = observer.subscribe(() => {});
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    const signal = read.mock.calls[0]?.[0]?.signal as AbortSignal;
    const changed = spaceChanged("capabilities", client);
    first.resolve({ model: null });
    await changed;
    await vi.waitFor(() => expect(client.getQueryData(queryKey)).toEqual({ model: "locked" }));
    expect(signal.aborted).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    client.clear();
  }
});

it("keeps a saved page edit when cancelling an older read and the refresh fails", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const first = deferred<{ title: string }>();
  const read = vi
    .fn()
    .mockImplementationOnce(() => first.promise)
    .mockRejectedValue(new Error("offline"));
  const queryKey = key("pages", "get");
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: read,
    initialData: { title: "Before" },
  });
  const stop = observer.subscribe(() => {});
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    client.setQueriesData({ queryKey }, { title: "Saved edit" });
    const changed = spaceChanged("pages", client);
    first.resolve({ title: "Before" });
    await changed;
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(client.getQueryData(queryKey)).toEqual({ title: "Saved edit" });
  } finally {
    stop();
    client.clear();
  }
});

it("does not cancel an unobserved routine read owned by chat synchronization", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const first = deferred<string[]>();
  const read = client.fetchQuery({
    queryKey: key("routines", "list"),
    queryFn: () => first.promise,
  });
  const result = read.then(
    (data) => ({ data }),
    (error: unknown) => ({ error }),
  );
  await spaceChanged("routines", client);
  first.resolve(["updated routine"]);
  expect(await result).toEqual({ data: ["updated routine"] });
  client.clear();
});

it("invalidates an incomplete onboarding checklist on app, capability, and roster changes only", async () => {
  const client = new QueryClient();
  const incomplete = key("onboarding", "checklist");
  client.setQueryData(incomplete, {
    eligible: true,
    creditsEnabled: false,
    totalRewardCents: 0,
    earnedRewardCents: 0,
    steps: [
      { id: "first_message", completed: true, rewardCents: 0 },
      { id: "connect_app", completed: false, rewardCents: 0 },
    ],
  });

  await spaceChanged("capabilities", client);
  expect(client.getQueryState(incomplete)?.isInvalidated).toBe(true);

  client.setQueryData(incomplete, {
    eligible: true,
    creditsEnabled: false,
    totalRewardCents: 0,
    earnedRewardCents: 0,
    steps: [
      { id: "first_message", completed: true, rewardCents: 0 },
      { id: "connect_app", completed: true, rewardCents: 0 },
    ],
  });
  await spaceChanged("integrations", client);
  await refreshOnboardingChecklist(client);
  expect(client.getQueryState(incomplete)?.isInvalidated).toBe(false);
});

it("lets an in-flight onboarding checklist read finish without aborting on rapid signals", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const incomplete = {
    eligible: true,
    creditsEnabled: false,
    totalRewardCents: 0,
    earnedRewardCents: 0,
    steps: [{ id: "connect_app", completed: false, rewardCents: 0 }],
  };
  const complete = {
    ...incomplete,
    steps: [{ id: "connect_app", completed: true, rewardCents: 0 }],
  };
  const first = deferred<typeof incomplete>();
  const read = vi
    .fn()
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValue(complete);
  const queryKey = key("onboarding", "checklist");
  const observer = new QueryObserver(client, { queryKey, queryFn: read });
  const stop = observer.subscribe(() => {});
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    const signal = read.mock.calls[0]?.[0]?.signal as AbortSignal;
    const changed = spaceChanged("runs", client);
    first.resolve(incomplete);
    await changed;
    await vi.waitFor(() => expect(client.getQueryData(queryKey)).toEqual(complete));
    expect(signal.aborted).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    client.clear();
  }
});
