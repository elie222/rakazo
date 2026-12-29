// @vitest-environment ctrl-dom

import type { Bot, Routine } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { queryClient } from "../../../lib/query/query";
import { useComposerMentions } from "./use-composer-mentions";

vi.mock("@rakazo/i18n/cron", () => ({ cronLabels: () => undefined }));
vi.mock("../../../lib/query/query", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return {
    queryClient: new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000, refetchOnMount: "always" } },
    }),
  };
});

const bots = Array.from({ length: 100 }, (_, index) => ({
  id: `bot-${index}`,
  name: `Bot ${index}`,
})) as Bot[];
const rows = (botId: string, name = botId) =>
  [{ id: `routine-${botId}`, botId, name, crons: [] }] as unknown as Routine[];
const key = (space: string, botId: string) => [space, "routines", botId];
function fixture(space: string) {
  const batch = vi.fn(async ({ botIds }: { botIds: string[] }) =>
    [...botIds].reverse().map((botId) => ({ botId, routines: rows(botId, space) })),
  );
  const single = vi.fn(async ({ botId }: { botId: string }) => rows(botId, space));
  const props = {
    rpc: {
      routines: { listForMentions: batch, list: single },
      connections: { catalog: async () => [], list: async () => [] },
    },
    queries: {
      spaces: {
        members: {
          list: {
            queryOptions: () => ({
              queryKey: [space, "members"],
              queryFn: async () => ({
                members: [{ userId: "bea", name: "Bea", email: "bea@example.test" }],
              }),
            }),
          },
        },
      },
      routines: {
        list: {
          queryOptions: ({ input }: { input: { botId: string } }) => ({
            queryKey: key(space, input.botId),
            queryFn: () => single(input),
          }),
        },
      },
      connections: {
        catalog: { queryKey: () => [space, "connections"] },
        key: () => [space, "connections"],
      },
    },
    bots,
    groups: [],
    groupId: undefined,
    integrationsOpen: false,
    initialBotsLoaded: true,
  } as unknown as Parameters<typeof useComposerMentions>[0];
  return { props, batch, single };
}
let latest: ReturnType<typeof useComposerMentions>;
function Probe({ props }: { props: Parameters<typeof useComposerMentions>[0] }) {
  latest = useComposerMentions(props);
  return null;
}

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

function mountComposer(initial: Parameters<typeof useComposerMentions>[0]) {
  const root = createRoot(document.createElement("div"));
  const render = (props = initial) =>
    act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Probe, { props }),
        ),
      ),
    );
  return { root, render };
}

it("hides cached teammates when switching from a shared bot to a private chat", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const props = { ...fixture("space-a").props, spaceId: "space-a", userId: "me", bots: [] };
  const { root, render } = mountComposer(props);
  const bot = bots[0]!;
  await queryClient.fetchQuery(
    props.queries.spaces.members.list.queryOptions({ input: { spaceId: props.spaceId } }),
  );
  await render({ ...props, activeBot: { ...bot, conversationMode: "shared" } });
  expect(latest.composerMentionTargets).toMatchObject([{ kind: "person", id: "bea" }]);
  await render({ ...props, activeBot: { ...bot, conversationMode: "private" } });
  expect(latest.composerMentionTargets).toEqual([]);
  await act(async () => root.unmount());
});

it("keeps per-bot cache data and one-bot invalidation while batching the cold roster", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const f = fixture("space-a");
  const pending = deferred();
  f.batch.mockImplementationOnce(async ({ botIds }) => {
    await pending.promise;
    return [...botIds].reverse().map((botId) => ({ botId, routines: rows(botId, "space-a") }));
  });
  const { root, render } = mountComposer(f.props);
  queryClient.setQueryData(key("space-a", "bot-0"), rows("bot-0", "Cached"));
  await render();
  expect(latest.composerMentionTargets.filter((target) => target.kind === "routine")).toMatchObject(
    [{ name: "Cached" }],
  );
  pending.resolve();
  await act(async () => {
    await vi.waitFor(() =>
      expect(queryClient.getQueryData(key("space-a", "bot-99"))).toEqual(rows("bot-99", "space-a")),
    );
  });
  expect(f.batch).toHaveBeenCalledTimes(1);
  expect(f.single).not.toHaveBeenCalled();
  expect(latest.composerMentionTargets.filter((target) => target.kind === "routine")).toHaveLength(
    100,
  );
  // Renaming a roster row keeps its query and existing data.
  await render({
    ...f.props,
    bots: bots.map((bot, index) => (index === 0 ? { ...bot, name: "Renamed" } : bot)),
  });
  expect(f.batch).toHaveBeenCalledTimes(1);
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: key("space-a", "bot-0"), exact: true });
  });
  expect(f.single).toHaveBeenCalledExactlyOnceWith({ botId: "bot-0" }, expect.anything());
  expect(f.batch).toHaveBeenCalledTimes(1);
  const saved = queryClient.getQueryData(key("space-a", "bot-0"));
  f.single.mockRejectedValueOnce(new Error("offline"));
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: key("space-a", "bot-0"), exact: true });
  });
  expect(queryClient.getQueryData(key("space-a", "bot-0"))).toEqual(saved);
  // A different scope has separate keys and a separately pinned client.
  const other = fixture("space-b");
  await render(other.props);
  await act(async () => {
    await vi.waitFor(() =>
      expect(queryClient.getQueryData(key("space-b", "bot-99"))).toEqual(rows("bot-99", "space-b")),
    );
  });
  expect(queryClient.getQueryData(key("space-a", "bot-99"))).toEqual(rows("bot-99", "space-a"));
  expect(other.batch).toHaveBeenCalledTimes(1);
  act(() => root.unmount());
});

it("defers routine and member mention queries while mentionsActive is false without blocking footerLogos", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const f = fixture("space-c");
  const membersSpy = vi.fn(async () => ({
    members: [{ userId: "bea", name: "Bea", email: "bea@example.test" }],
  }));
  const catalogSpy = vi.fn(async () => [
    {
      slug: "github",
      name: "GitHub",
      logo: "https://example.test/gh.png",
      connected: true,
      connectorId: "gh",
    },
  ]);
  const connectionsSpy = vi.fn(async () => [
    {
      id: "conn-1",
      provider: "github",
      displayName: "GitHub",
      status: "connected",
      connectorId: "gh",
    },
  ]);
  const props = {
    ...f.props,
    spaceId: "space-c",
    userId: "me",
    bots: bots.slice(0, 5),
    activeBot: { ...bots[0]!, conversationMode: "shared" },
    rpc: {
      routines: { listForMentions: f.batch, list: f.single },
      connections: { catalog: catalogSpy, list: connectionsSpy },
    },
    queries: {
      ...f.props.queries,
      spaces: {
        members: {
          list: {
            queryOptions: () => ({
              queryKey: ["space-c", "members"],
              queryFn: membersSpy,
            }),
          },
        },
      },
    },
    mentionsActive: false,
  } as unknown as Parameters<typeof useComposerMentions>[0];

  const { root, render } = mountComposer(props);
  await render();
  await act(async () => {
    await vi.waitFor(() => expect(connectionsSpy).toHaveBeenCalledTimes(1));
  });
  expect(f.batch).not.toHaveBeenCalled();
  expect(f.single).not.toHaveBeenCalled();
  expect(membersSpy).not.toHaveBeenCalled();
  expect(latest.footerLogos).toEqual([{ name: "GitHub", logo: "https://example.test/gh.png" }]);

  await render({ ...props, mentionsActive: true });
  await act(async () => {
    await vi.waitFor(() => {
      expect(f.batch).toHaveBeenCalledTimes(1);
      expect(membersSpy).toHaveBeenCalledTimes(1);
      expect(latest.composerMentionTargets.some((target) => target.kind === "person")).toBe(true);
      expect(latest.composerMentionTargets.some((target) => target.kind === "routine")).toBe(true);
    });
  });
  act(() => root.unmount());
});
