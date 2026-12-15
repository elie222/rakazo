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
    ? t`${plural(connectedMembers, { one: "# connected member", other: "# connected members" })}`
    : null;
  const organization = shared
    ? t`${plural(shared, { one: "# shared connection", other: "# shared connections" })}`
    : null;
  return { title, detail: [personal, organization].filter(Boolean).join(", ") };
}
