import {
  CONNECTOR_KEY_SEPARATORS,
  FEATURED_CONNECTOR_KEYS,
  FEATURED_CONNECTOR_LABELS,
  MCP_SOURCE_PRESETS,
  normalizeConnectorKey,
} from "@rakazo/core";
import { GUEST_ROLE } from "../billing/billing.js";
import type { PrismaClient } from "../database/client.js";
import { managedOrganizationId } from "./organization-items.js";
import { OrganizationAdminRequiredError } from "./organization-members.js";

// Never return a client-supplied provider, label or endpoint. All unknown apps share one row.
const labels = JSON.stringify(
  Object.fromEntries([
    ...MCP_SOURCE_PRESETS.map((item) => [normalizeConnectorKey(item.id), item.name]),
    ...Array.from(FEATURED_CONNECTOR_KEYS, ([key, id]) => [key, FEATURED_CONNECTOR_LABELS[id]]),
  ]),
);

export async function getOrganizationIntegrations(
  db: PrismaClient,
  actor: { spaceId: string; userId: string },
) {
  // Never combine an earlier admin role with connections added after demotion.
  return db.$transaction(
    async (tx) => {
      const organizationId = await managedOrganizationId(tx, actor);
      const membership =
        organizationId &&
        (await tx.spaceMember.findUnique({
          where: {
            spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId },
            organizationId,
            space: { pausedAt: null },
          },
          select: { id: true },
        }));
      if (!membership) throw new OrganizationAdminRequiredError();

      // This inventory reflects saved status. Opening it must not contact members’ providers.
      // Personal integrations count only where they were created. Account-wide availability
      // and cross-Space grants must never import items from another organization.
      return tx.$queryRaw<
        Array<{
          kind: "mcp" | "app";
          name: string | null;
          connectedMembers: number;
          shared: number;
        }>
      >`
    WITH owners AS (
      SELECT sm."spaceId", sm."userId" FROM space_members sm
      JOIN spaces s ON s.id = sm."spaceId" AND s."organizationId" = sm."organizationId"
      JOIN member m ON m."userId" = sm."userId" AND m."organizationId" = sm."organizationId"
      WHERE sm."organizationId" = ${organizationId} AND s."deletingAt" IS NULL AND m.role <> ${GUEST_ROLE}
    ), items AS (
      SELECT c.provider, c."userId" FROM connections c
      JOIN owners o ON o."spaceId" = c."spaceId" AND o."userId" = c."userId"
      WHERE c."organizationId" IS NULL AND c.status = 'connected'
      UNION ALL
      SELECT NULL, m."userId" FROM mcp_servers m
      JOIN spaces home ON home.id = m."spaceId" AND home."deletingAt" IS NULL
      WHERE m."organizationId" IS NULL AND m.enabled AND m."inventoryOrganizationId" = ${organizationId}
        -- Plugin connectors keep the plugin's home even when enabled in a different team.
        AND EXISTS (SELECT 1 FROM owners o WHERE o."userId" = m."userId"
          AND (m."installId" IS NOT NULL OR o."spaceId" = m."spaceId"))
      UNION ALL
      SELECT NULL, i."userId" FROM capability_installs i
      JOIN owners o ON o."spaceId" = i."spaceId" AND o."userId" = i."userId"
      WHERE i.kind = 'mcp' AND i."organizationId" IS NULL AND i."inventoryOrganizationId" = ${organizationId}
      UNION ALL
      SELECT provider, NULL FROM connections
      WHERE "organizationId" = ${organizationId} AND status = 'connected'
      UNION ALL
      SELECT NULL, NULL FROM mcp_servers
      WHERE "organizationId" = ${organizationId} AND enabled
    ), labeled AS (
      SELECT CASE WHEN provider IS NULL THEN 'mcp' ELSE 'app' END AS kind,
        ${labels}::jsonb ->> regexp_replace(lower(provider COLLATE "C"), ${CONNECTOR_KEY_SEPARATORS.source}, '', 'g') AS name, "userId"
      FROM items
    )
    SELECT kind, name, count(DISTINCT "userId")::int AS "connectedMembers",
      (count(*) FILTER (WHERE "userId" IS NULL))::int AS shared
    FROM labeled
    GROUP BY kind, name
    ORDER BY "connectedMembers" DESC, shared DESC, coalesce(name, kind)
  `;
    },
    { isolationLevel: "RepeatableRead" },
  );
}
