import { plural, t } from "@lingui/core/macro";
import type { RpcOutput } from "@rakazo/contracts";

export function integrationSummary({
  name,
  kind,
  shared,
  connectedMembers,
}: RpcOutput<"organizations/integrations">[number]) {
  const title = name ?? (kind === "mcp" ? t`MCP servers` : t`Other apps`);
  const personal = connectedMembers
    ? t`${plural(connectedMembers, { one: "# member", other: "# members" })}`
    : null;
  const organization = shared
    ? t`${plural(shared, { one: "# shared connection", other: "# shared connections" })}`
    : null;
  return { title, detail: [personal, organization].filter(Boolean).join(", ") };
}

export function inventoryUnavailable() {
  return t`You need an active Space in this organization to view integrations.`;
}

export function inventoryNote() {
  return t`Counts use saved connection status and enabled MCP servers. Personal servers with unknown origins are excluded.`;
}
