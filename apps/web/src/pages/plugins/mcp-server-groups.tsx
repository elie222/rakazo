import { Trans, useLingui } from "@lingui/react/macro";
import type { McpServerGroup } from "@rakazo/contracts";
import {
  mcpGroupAdding,
  mcpGroupConnectServers,
  pickedMcpGroupApps,
  toggleMcpGroupApp,
} from "@rakazo/contracts";
import { Button, Checkbox } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Check, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { ErrorNotice } from "../../components/ErrorNotice";
import { connectMcpGroup } from "../../lib/integrations/mcp-connect";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { selectedSpaceId } from "../../lib/query/rpc";
import { errorDetails } from "../../lib/query/user-error";
import { ConnectorIcon } from "./parts";

type Action = { kind: "connect" | "disconnect"; group: McpServerGroup; servers?: string[] };

/** Apps the deployment owner set up together: one sign-in connects the ones the person picks. */
export function McpServerGroups() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const spaceId = selectedSpaceId();
  const groupsQuery = useQuery(queries.mcp.groups.list.queryOptions());
  const [ticks, setTicks] = useState<{ spaceId: string | null; byGroup: Record<string, string[]> }>(
    () => ({ spaceId: selectedSpaceId(), byGroup: {} }),
  );
  const ticked = ticks.spaceId === spaceId ? ticks.byGroup : {};
  const setTicked = (update: (current: Record<string, string[]>) => Record<string, string[]>) =>
    setTicks((current) => {
      const byGroup = current.spaceId === spaceId ? current.byGroup : {};
      return { spaceId, byGroup: update(byGroup) };
    });
  const change = useSave({
    save: async ({ kind, group, servers }: Action, rpc) => {
      if (kind === "connect") await connectMcpGroup(group.id, servers);
      else await rpc.mcp.groups.disconnect({ groupId: group.id });
    },
    stale: [queries.mcp.groups.list.queryKey(), queries.mcp.servers.list.queryKey()],
    onSaved: (_saved, { group }) => setTicked(({ [group.id]: _done, ...rest }) => rest),
  });
  const groups = groupsQuery.data ?? [];
  if (groups.length === 0) return null;
  return (
    <section data-testid="mcp-server-groups" className="mb-4 grid grid-cols-1 gap-2">
      {groups.map((group) => {
        const working = change.pending && change.input?.group.id === group.id;
        const picked = pickedMcpGroupApps(group, ticked[group.id]);
        const adding = mcpGroupAdding(group, picked);
        const toggle = (name: string, on: boolean) =>
          setTicked((current) => ({
            ...current,
            [group.id]: toggleMcpGroupApp(group, picked, name, on),
          }));
        return (
          <div
            key={group.id}
            data-testid="mcp-server-group"
            className="flex min-w-0 items-start gap-3 rounded-xl px-2.5 py-2"
          >
            <ConnectorIcon name={group.name} logo={group.logo} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body-lg font-medium">{group.name}</span>
              <fieldset className="mt-0.5 flex flex-wrap gap-x-3 gap-y-1 text-body-sm text-muted-foreground">
                <legend className="sr-only">{t`Apps to connect in ${group.name}`}</legend>
                {group.servers.map((server, index) => {
                  const id = `mcp-group-${group.id}-app-${index}`;
                  return (
                    <span key={server.name} className="inline-flex items-center gap-1.5">
                      <Checkbox
                        id={id}
                        checked={server.connected === true || picked.includes(server.name)}
                        // An app already connected stays: remove it from the apps list instead.
                        disabled={server.connected === true || change.pending}
                        aria-label={t`Connect ${server.name}`}
                        onCheckedChange={(checked) => toggle(server.name, checked === true)}
                      />
                      <label htmlFor={id}>{server.name}</label>
                    </span>
                  );
                })}
              </fieldset>
              {group.status === "none" ? null : (
                <span
                  className={`flex min-w-0 items-center gap-1 text-body-sm ${group.status === "connected" ? "text-success" : "text-warning"}`}
                >
                  {group.status === "connected" ? (
                    <Check aria-hidden="true" className="size-3.5 shrink-0" />
                  ) : (
                    <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
                  )}
                  <span className="truncate">
                    {group.status === "connected" ? (
                      <Trans>Connected</Trans>
                    ) : (
                      <Trans>Needs sign-in</Trans>
                    )}
                  </span>
                </span>
              )}
            </span>
            {group.status === "connected" && !adding ? null : (
              <Button
                variant="outline"
                size="sm"
                disabled={change.pending || picked.length === 0}
                aria-label={t`Connect ${group.name}`}
                onClick={() =>
                  change.run({
                    kind: "connect",
                    group,
                    servers: mcpGroupConnectServers(group, picked),
                  })
                }
              >
                {working && change.input?.kind === "connect" ? (
                  <Trans>Connecting…</Trans>
                ) : group.status === "reconnect" ? (
                  <Trans>Reconnect</Trans>
                ) : group.status === "connected" ? (
                  <Trans>Add apps</Trans>
                ) : (
                  <Trans>Connect</Trans>
                )}
              </Button>
            )}
            {group.status === "none" ? null : (
              <Button
                variant="ghost"
                size="sm"
                disabled={change.pending}
                aria-label={t`Disconnect ${group.name}`}
                onClick={() => change.run({ kind: "disconnect", group })}
              >
                <Trans>Disconnect</Trans>
              </Button>
            )}
          </div>
        );
      })}
      {change.error ? (
        <ErrorNotice
          error={errorDetails(
            change.error,
            change.input?.kind === "disconnect" ? t`Could not disconnect` : t`Could not connect`,
          )}
        />
      ) : null}
    </section>
  );
}

/** Group apps connected through their group's sign-in, as the header's connected count shows them. */
export function connectedGroupApps(groups: readonly McpServerGroup[]): string[] {
  return groups
    .filter((group) => group.status === "connected")
    .flatMap((group) =>
      group.servers.filter((server) => server.connected === true).map((server) => server.name),
    );
}

export type McpGroupMatch = { group: McpServerGroup; name: string; connected: boolean };

/** The apps of the owner's groups whose name matches a search, connected or not. */
export function mcpGroupMatches(groups: readonly McpServerGroup[], query: string): McpGroupMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return groups.flatMap((group) =>
    group.servers
      .filter((server) => server.name.toLowerCase().includes(needle))
      .map((server) => ({
        group,
        name: server.name,
        connected: group.status === "connected" && server.connected === true,
      })),
  );
}

/** Search results for apps in the owner's groups: icon, name, and Connect or Connected. */
export function McpGroupMatchRows({ matches }: { matches: readonly McpGroupMatch[] }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const change = useSave({
    save: async ({ group, name }: McpGroupMatch, _rpc) => {
      const keep = group.servers
        .filter((server) => server.connected === true || server.name === name)
        .map((server) => server.name);
      await connectMcpGroup(group.id, mcpGroupConnectServers(group, keep));
    },
    stale: [queries.mcp.groups.list.queryKey(), queries.mcp.servers.list.queryKey()],
  });
  if (matches.length === 0) return null;
  return (
    <section data-testid="mcp-group-matches" className="mb-2 grid grid-cols-1 gap-2">
      {matches.map((match) => (
        <div
          key={`${match.group.id}:${match.name}`}
          className="flex min-w-0 items-center gap-3 rounded-xl px-2.5 py-2"
        >
          <ConnectorIcon name={match.name} logo={match.group.logo} />
          <span className="min-w-0 flex-1 truncate text-body-lg font-medium">{match.name}</span>
          {match.connected ? (
            <span className="flex items-center gap-1 text-body-sm text-success">
              <Check aria-hidden="true" className="size-3.5 shrink-0" />
              <Trans>Connected</Trans>
            </span>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={change.pending}
              aria-label={t`Connect ${match.name}`}
              onClick={() => change.run(match)}
            >
              <Trans>Connect</Trans>
            </Button>
          )}
        </div>
      ))}
      {change.error ? (
        <ErrorNotice error={errorDetails(change.error, t`Could not connect`)} />
      ) : null}
    </section>
  );
}
