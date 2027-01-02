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

/** What to say after an API import that could not keep every operation; null when it kept all. */
export function omittedOperationsNotice({
  operationCount,
  omittedOperationCount,
}: Pick<RpcOutput<"capabilities/install">, "operationCount" | "omittedOperationCount">) {
  if (!operationCount || !omittedOperationCount) return null;
  const total = operationCount + omittedOperationCount;
  return plural(total, {
    one: `Added the first ${operationCount} of # operation.`,
    other: `Added the first ${operationCount} of # operations.`,
  });
}
