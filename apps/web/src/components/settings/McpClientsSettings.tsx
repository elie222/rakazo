import { Button } from "@autobots/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { ConfirmDialog } from "../ConfirmDialog";
import { SettingsGroup, SettingsRow } from "./SettingsRows";

export function McpClientsSettings() {
  return (
    <SpaceRpcProvider spaceId={null}>
      <McpClientList />
    </SpaceRpcProvider>
  );
}

function McpClientList() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const clients = useQuery(queries.mcpClients.list.queryOptions());
  const [selected, setSelected] = useState<{ id: string; label: string } | null>(null);
  const disconnect = useSave({
    save: (id: string, rpc) => rpc.mcpClients.disconnect({ id }),
    stale: [queries.mcpClients.list.queryKey()],
    onSaved: () => setSelected(null),
  });
  if (!clients.data?.length && !selected) return null;

  return (
    <SettingsGroup title={<Trans>MCP clients</Trans>}>
      {clients.data?.map(({ id, label }) => {
        const name = label ?? t`MCP client`;
        return (
          <SettingsRow
            key={id}
            label={<span className="break-all">{name}</span>}
            control={
              <Button
                variant="secondary"
                size="sm"
                aria-label={t`Disconnect ${name}`}
                onClick={() => setSelected({ id, label: name })}
              >
                <Trans>Disconnect</Trans>
              </Button>
            }
          />
        );
      })}
      {selected ? (
        <ConfirmDialog
          title={t`Disconnect ${selected.label}?`}
          onCancel={() => {
            disconnect.reset();
            setSelected(null);
          }}
          busy={disconnect.pending}
          error={disconnect.error ? t`Could not disconnect` : null}
          confirmLabel={<Trans>Disconnect</Trans>}
          onConfirm={() => disconnect.run(selected.id)}
        />
      ) : null}
    </SettingsGroup>
  );
}
