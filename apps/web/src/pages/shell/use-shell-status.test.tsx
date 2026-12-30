// @vitest-environment ctrl-dom

import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { SpaceQueries } from "../../lib/query/query";
import { queryClient } from "../../lib/query/query";
import type { ShellStatusOptions } from "./use-shell-status";
import { useShellStatus } from "./use-shell-status";

vi.mock("../../lib/query/query", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return {
    queryClient: new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    }),
  };
});

function fixture() {
  const skillsList = vi.fn(async () => [{ id: "skill-1", name: "deploy" }]);
  const messagingStatus = vi.fn(async () => ({
    enabled: true,
    providers: ["slack"],
    identities: [],
  }));
  const installationsList = vi.fn(async () => ({ installations: [] }));
  const voiceStatus = vi.fn(async () => ({ transcribe: true }));
  const queries = {
    agentSkills: {
      list: {
        queryKey: () => ["space-a", "agentSkills"],
        queryOptions: () => ({ queryKey: ["space-a", "agentSkills"], queryFn: skillsList }),
      },
    },
    messaging: {
      status: {
        queryOptions: () => ({
          queryKey: ["space-a", "messaging", "status"],
          queryFn: messagingStatus,
        }),
      },
      installations: {
        list: {
          queryOptions: () => ({
            queryKey: ["space-a", "messaging", "installations"],
            queryFn: installationsList,
          }),
        },
      },
    },
    voice: {
      status: {
        queryOptions: () => ({ queryKey: ["space-a", "voice", "status"], queryFn: voiceStatus }),
      },
    },
  } as unknown as SpaceQueries;
  return { queries, skillsList, messagingStatus, installationsList, voiceStatus };
}

let latest: ReturnType<typeof useShellStatus>;
function Probe({
  queries,
  signedIn,
  options,
}: {
  queries: SpaceQueries;
  signedIn: boolean;
  options?: ShellStatusOptions;
}) {
  latest = useShellStatus(queries, signedIn, options);
  return null;
}

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

it("defers agentSkills and messaging queries until enabled or refreshed on slash open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const f = fixture();
  const root = createRoot(document.createElement("div"));
  const render = (options?: ShellStatusOptions) =>
    act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Probe, { queries: f.queries, signedIn: true, options }),
        ),
      );
    });

  await render({ loadSkills: false, loadMessaging: false });
  await act(async () => {
    await vi.waitFor(() => expect(f.voiceStatus).toHaveBeenCalledTimes(1));
  });
  expect(f.skillsList).not.toHaveBeenCalled();
  expect(f.messagingStatus).not.toHaveBeenCalled();
  expect(f.installationsList).not.toHaveBeenCalled();

  await act(async () => {
    latest.refreshAgentSkills();
  });
  await act(async () => {
    await vi.waitFor(() => {
      expect(f.skillsList).toHaveBeenCalledTimes(1);
      expect(latest.agentSkills).toHaveLength(1);
    });
  });
  expect(f.messagingStatus).not.toHaveBeenCalled();

  await render({ loadSkills: false, loadMessaging: true });
  await act(async () => {
    await vi.waitFor(() => {
      expect(f.messagingStatus).toHaveBeenCalledTimes(1);
      expect(f.installationsList).toHaveBeenCalledTimes(1);
      expect(latest.messagingEnabled).toBe(true);
    });
  });
  act(() => root.unmount());
});
