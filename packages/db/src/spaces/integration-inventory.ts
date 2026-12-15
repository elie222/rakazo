import {
  FEATURED_CONNECTOR_LABELS,
  MCP_SOURCE_PRESETS,
  matchFeaturedConnectorId,
} from "@rakazo/core";
import { GUEST_ROLE } from "../billing/billing.js";
import type { PrismaClient } from "../database/client.js";
import { managedOrganizationId } from "./organization-items.js";
import { OrganizationAdminRequiredError } from "./organization-members.js";

// Provider slugs can be supplied by a client. Only return names from the product catalog.
function serviceName(provider: string) {
  const featured = matchFeaturedConnectorId(provider);
  if (featured) return FEATURED_CONNECTOR_LABELS[featured];
  return MCP_SOURCE_PRESETS.find((item) => item.id === provider.toLowerCase())?.name ?? null;
}

export async function getOrganizationIntegrations(
  db: PrismaClient,
  actor: { spaceId: string; userId: string },
) {
  const organizationId = await managedOrganizationId(db, actor);
  if (!organizationId) throw new OrganizationAdminRequiredError();

  // This inventory reflects saved status. Opening it must not contact members’ providers.
  // Personal integrations count only where they were created. Account-wide availability
  // and cross-Space grants must never import items from another organization.
  const items = await db.$queryRaw<Array<{ provider: string | null; userId: string | null }>>`
    WITH owners AS (
      SELECT sm."spaceId", sm."userId" FROM space_members sm
      JOIN spaces s ON s.id = sm."spaceId" AND s."organizationId" = sm."organizationId"
      JOIN member m ON m."userId" = sm."userId" AND m."organizationId" = sm."organizationId"
      WHERE sm."organizationId" = ${organizationId} AND s."deletingAt" IS NULL AND m.role <> ${GUEST_ROLE}
    )
    SELECT c.provider, c."userId" FROM connections c
    JOIN owners o ON o."spaceId" = c."spaceId" AND o."userId" = c."userId"
    WHERE c."organizationId" IS NULL AND c.status = 'connected'
    UNION ALL
    SELECT NULL, m."userId" FROM mcp_servers m
    JOIN owners o ON o."spaceId" = m."spaceId" AND o."userId" = m."userId"
    WHERE m."organizationId" IS NULL AND m.enabled
    UNION ALL
    SELECT provider, NULL FROM connections
    WHERE "organizationId" = ${organizationId} AND status = 'connected'
    UNION ALL
    SELECT NULL, NULL FROM mcp_servers
    WHERE "organizationId" = ${organizationId} AND enabled
  `;
  const services = new Map<
    string,
    { name: string | null; kind: "app" | "mcp"; members: Set<string>; shared: number }
  >();
  for (const item of items) {
    const kind = item.provider === null ? "mcp" : "app";
    const name = item.provider === null ? null : serviceName(item.provider);
    // Each row counts people once, including across all apps grouped under Other apps.
    const key = name ?? kind;
    const service = services.get(key) ?? { name, kind, members: new Set<string>(), shared: 0 };
    if (item.userId === null) service.shared++;
    else service.members.add(item.userId);
    services.set(key, service);
  }
  return Array.from(services.values(), ({ kind, name, members, shared }) => ({
    kind,
    name,
    connectedMembers: members.size,
    shared,
  })).sort(
    (a, b) =>
      b.connectedMembers - a.connectedMembers ||
      b.shared - a.shared ||
      (a.name ?? a.kind).localeCompare(b.name ?? b.kind),
  );
}
