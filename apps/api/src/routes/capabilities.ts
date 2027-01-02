import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import {
  applyMcpSourcePreset,
  createPluginMarketplace,
  installsInPart,
  isTransientFetchError,
  paidServicesProviderId,
  pluginPreviewDto,
  pluginSourceErrorMessage,
  prepareApiInstall,
  prepareGraphqlInstall,
  previewPluginInstall,
  verifyMcpInstall,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ConnectionSetupError, spaceToolKey } from "@rakazo/contracts";
import {
  ClientError,
  CURATED_SKILL_PACKS,
  comparePlugins,
  containsSecret,
  filterCatalogResultsForOrigin,
  mapConcurrent,
  matchesPluginQuery,
  mcpSourcePresetsFor,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  allowConnectedTool,
  assertPersonalToolAllowed,
  assertToolAllowed,
  itemSecretIn,
  managedOrganizationId,
  OrganizationAdminRequiredError,
  personalOrOrganizationItemIn,
  spaceAvailability,
  withMcpApprovalTransaction,
} from "@rakazo/db";
import { requireAdmin } from "../auth/admins.js";
import {
  PUBLIC_INTEGRATION_CATALOG_URL,
  searchIntegrationCatalog,
} from "../integrations/integration-catalog.js";
import type { DeviceFlowPreset } from "../integrations/mcp-device-flow.js";
import { beginMcpDeviceFlow, pollMcpDeviceFlow } from "../integrations/mcp-device-flow.js";
import { assertMcpRemoteEndpoint, mayUsePrivateEndpoint } from "../integrations/mcp-servers.js";
import {
  installConfig,
  installPlugin,
  lockPluginInstalls,
  rethrowUnlessPluginSourceFailed,
  setPluginParts,
} from "../integrations/plugin-installs.js";
import {
  approvedPluginEntries,
  countPluginSubmissions,
  listPluginSubmissions,
  reviewPluginSubmission,
} from "../integrations/plugin-submissions.js";
import { searchSkillDirectory } from "../integrations/skill-directory.js";
import {
  signalOrganizationCapabilities,
  signalSpaceCapabilities,
} from "../spaces/organization-capabilities.js";
import type { RouterContext } from "./context.js";

export function capabilitiesRoutes(ctx: RouterContext) {
  const { deps, mcpOAuth, removeMcpServersInTransaction, authed } = ctx;
  const inspectOAuth = (endpoint: string, signal?: AbortSignal) =>
    mcpOAuth.inspectOAuthRequirements(endpoint, signal);
  const onOrganizationChange = (id: string) =>
    signalOrganizationCapabilities(deps.prisma, deps.events, id);
  const pluginMarketplace =
    deps.pluginMarketplace ?? createPluginMarketplace(deps.pluginMarketplaceRead);
  /** Removes an install and, for a plugin, the servers, secrets and skills it added. */
  const removeInstall = async (actor: Actor, id: string) => {
    const removed = await withMcpApprovalTransaction(deps.prisma, async (tx) => {
      let notify: Array<{ threadId: string; seq: number }> = [];
      // Parts changes hold this lock while adding children; reading them without it could
      // miss a connector committed meanwhile and leave its secret behind.
      const managedId = await managedOrganizationId(tx, actor);
      await lockPluginInstalls(tx, actor);
      if (managedId) await lockPluginInstalls(tx, actor, managedId);
      const existing = await tx.capabilityInstall.findFirst({
        where: { id, ...personalOrOrganizationItemIn(actor) },
      });
      if (!existing) return;
      if (existing.organizationId && existing.organizationId !== managedId) {
        throw new OrganizationAdminRequiredError();
      }
      if (existing.kind === "plugin") {
        const servers = await tx.mcpServer.findMany({
          where: { installId: existing.id },
          select: { id: true, secretId: true, organizationId: true },
        });
        notify = await removeMcpServersInTransaction(tx, actor, servers);
        await tx.agentSkill.deleteMany({ where: { installId: existing.id } });
      }
      await tx.capabilityInstall.delete({ where: { id: existing.id } });
      if (existing.secretId) {
        const shared = await tx.capabilityInstall.count({
          where: { secretId: existing.secretId },
        });
        if (shared === 0) {
          await tx.secret.deleteMany({
            where: { id: existing.secretId, ...itemSecretIn(actor) },
          });
        }
      }
      return { organizationId: existing.organizationId, notify };
    });
    if (!removed) return;
    if (removed.organizationId) await onOrganizationChange(removed.organizationId);
    else signalSpaceCapabilities(deps.events, actor.spaceId);
    for (const event of removed.notify) await deps.events.notify(event.threadId, event.seq);
  };
  const availableSourcePresets = async () => {
    const configured = (await deps.integrationSettings?.configuredIds()) ?? [];
    const paidProvider = paidServicesProviderId();
    return mcpSourcePresetsFor(
      deps.env.webOrigin,
      paidProvider ? [...configured, paidProvider] : configured,
    );
  };

  const persistCapabilityInstall = async (
    actor: Actor,
    params: {
      kind: "skill" | "mcp" | "api" | "graphql";
      name: string;
      source: string;
      config: Record<string, unknown>;
      credential?: string;
      operationId: string;
      signal?: AbortSignal;
    },
  ) => {
    const stored = params.credential
      ? await deps.secrets.put(params.credential, {
          operationId: params.operationId,
          traceId: params.operationId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          signal: params.signal ?? new AbortController().signal,
        })
      : undefined;
    const digest = `sha256:${createHash("sha256")
      .update(JSON.stringify({ kind: params.kind, source: params.source, config: params.config }))
      .digest("hex")}`;
    const row = await deps.prisma.$transaction(async (tx) => {
      if (stored) {
        // A source the user adds reaches all their spaces, so its secret is the account's.
        await tx.secret.create({
          data: {
            id: stored.id,
            spaceId: null,
            userId: actor.userId,
            kind: "connector",
            ciphertext: stored.ciphertext,
          },
        });
      }
      if (params.kind !== "skill") await assertPersonalToolAllowed(tx, actor.spaceId, params.kind);
      const install = await tx.capabilityInstall.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          allSpaces: true,
          kind: params.kind,
          name: params.name.trim(),
          source: params.source,
          secretId: stored?.id,
          config: params.config as Prisma.InputJsonValue,
          digest,
          version: "1.0.0",
        },
      });
      if (params.kind !== "skill")
        await allowConnectedTool(tx, actor, [spaceToolKey("capability", install.id)]);
      return install;
    });
    signalSpaceCapabilities(deps.events, actor.spaceId);
    return {
      id: row.id,
      kind: row.kind as "skill" | "plugin" | "mcp" | "api" | "connection",
      name: row.name,
      source: row.source,
      version: row.version,
      digest: row.digest,
      secretConfigured: Boolean(row.secretId),
      config: installConfig(row),
      availability: spaceAvailability(row),
      createdAt: row.createdAt.toISOString(),
    };
  };
  return {
    marketplace: {
      catalog: authed.marketplace.catalog.handler(async ({ input }) => {
        const [catalog, approved] = await Promise.all([
          pluginMarketplace.catalog(input.query),
          approvedPluginEntries(deps.prisma),
        ]);
        // A plugin also listed by another registry shows once, as the version we reviewed.
        const reviewed = new Set(approved.map((entry) => entry.installedSource));
        const curated = CURATED_SKILL_PACKS.filter(
          (entry) =>
            !reviewed.has(entry.installedSource) && !pluginMarketplace.isUnreadable(entry.source),
        );
        for (const entry of curated) reviewed.add(entry.installedSource);
        return {
          ...catalog,
          entries: [
            ...approved.filter((entry) => matchesPluginQuery(entry, input.query)),
            ...curated.filter((entry) => matchesPluginQuery(entry, input.query)),
            ...catalog.entries.filter((entry) => !reviewed.has(entry.installedSource)),
          ].sort(comparePlugins),
        };
      }),
      skillDirectorySearch: authed.marketplace.skillDirectorySearch.handler(
        async ({ context, input }) => ({
          results: await searchSkillDirectory({
            query: input.query,
            signal: context.signal ?? new AbortController().signal,
            fetch: deps.remoteConnectors?.fetch,
          }),
        }),
      ),
      submissions: authed.marketplace.submissions.handler(async ({ context, input }) => {
        await requireAdmin(deps, context.actor.userId);
        return listPluginSubmissions(deps.prisma, input.status);
      }),
      submissionCounts: authed.marketplace.submissionCounts.handler(async ({ context }) => {
        await requireAdmin(deps, context.actor.userId);
        return countPluginSubmissions(deps.prisma);
      }),
      review: authed.marketplace.review.handler(async ({ context, input }) => {
        await requireAdmin(deps, context.actor.userId);
        return reviewPluginSubmission(deps, input, context.signal);
      }),
    },
    capabilities: {
      list: authed.capabilities.list.handler(async ({ context }) => {
        const managedId = await managedOrganizationId(deps.prisma, context.actor);
        const rows = await deps.prisma.capabilityInstall.findMany({
          where: personalOrOrganizationItemIn(context.actor),
          include: { availableIn: AVAILABILITY_SELECT },
        });
        return rows.map((row) => ({
          id: row.id,
          kind: row.kind as "skill" | "plugin" | "mcp" | "api" | "connection",
          name: row.name,
          source: row.source,
          version: row.version,
          digest: row.digest,
          secretConfigured: Boolean(row.secretId),
          config: installConfig(row),
          ...(row.organizationId
            ? { organization: true, manageable: row.organizationId === managedId }
            : { availability: spaceAvailability(row) }),
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      sourcePresets: authed.capabilities.sourcePresets.handler(() => availableSourcePresets()),
      deviceFlow: {
        begin: authed.capabilities.deviceFlow.begin.handler(async ({ context, input }) => {
          await assertPersonalToolAllowed(deps.prisma, context.actor.spaceId, "mcp");
          await assertToolAllowed(deps.prisma, context.actor);
          const presets = await availableSourcePresets();
          const preset = presets.find(
            (entry): entry is DeviceFlowPreset =>
              entry.id === input.presetId && Boolean(entry.url) && Boolean(entry.deviceFlow),
          );
          if (!preset) {
            throw new ClientError("NOT_FOUND", "Device sign-in is not available for this app.");
          }
          if (!deps.env.deviceFlowKey) {
            throw new ClientError("SERVICE_UNAVAILABLE", "Device sign-in is not configured.");
          }
          return await beginMcpDeviceFlow(preset, context.actor, deps.env.deviceFlowKey, {
            signal: context.signal,
            fetch: deps.remoteConnectors?.fetch,
          });
        }),
        poll: authed.capabilities.deviceFlow.poll.handler(async ({ context, input }) => {
          await assertPersonalToolAllowed(deps.prisma, context.actor.spaceId, "mcp");
          await assertToolAllowed(deps.prisma, context.actor);
          if (!deps.env.deviceFlowKey) {
            throw new ClientError("SERVICE_UNAVAILABLE", "Device sign-in is not configured.");
          }
          const presets = await availableSourcePresets();
          const outcome = await pollMcpDeviceFlow(
            input.sessionToken,
            presets,
            context.actor,
            deps.env.deviceFlowKey,
            {
              signal: context.signal,
              fetch: deps.remoteConnectors?.fetch,
            },
          );
          if (outcome.status !== "authorized") return outcome;
          const { source, config: presetConfig } = applyMcpSourcePreset(outcome.preset.url, {
            preset: outcome.preset.id,
          });
          const verified = await verifyMcpInstall({
            source,
            config: presetConfig,
            credential: outcome.accessToken,
            signal: context.signal,
            remote: deps.remoteConnectors,
            allowPrivateEndpoint: mayUsePrivateEndpoint(deps),
          });
          const install = await persistCapabilityInstall(context.actor, {
            kind: "mcp",
            name: outcome.preset.name,
            source,
            config: verified.config,
            credential: outcome.accessToken,
            operationId: "capabilities.deviceFlow.poll",
            signal: context.signal,
          });
          return { status: "connected" as const, install };
        }),
      },
      catalogSearch: authed.capabilities.catalogSearch.handler(async ({ context, input }) => {
        const baseUrl =
          deps.env.integrationsCatalogUrl ??
          (input.usePublicCatalog ? PUBLIC_INTEGRATION_CATALOG_URL : undefined);
        if (!baseUrl) return { enabled: false, results: [] };
        const results = filterCatalogResultsForOrigin(
          await searchIntegrationCatalog({
            baseUrl,
            query: input.query,
            signal: context.signal ?? new AbortController().signal,
            fetch: deps.remoteConnectors?.fetch,
          }),
          deps.env.webOrigin,
        );
        return { enabled: true, results };
      }),
      install: authed.capabilities.install.handler(async ({ context, input }) => {
        if (input.kind === "plugin") {
          const installed = await installPlugin(
            {
              prisma: deps.prisma,
              secrets: deps.secrets,
              fetcher: deps.pluginRepoFetcher,
              onOrganizationChange,
              assertEndpoint: (endpoint) => assertMcpRemoteEndpoint(endpoint, deps),
              inspectOAuth,
            },
            context.actor,
            input,
            context.signal,
          );
          if (!input.organization) signalSpaceCapabilities(deps.events, context.actor.spaceId);
          return installed;
        }
        if (input.organization)
          throw new ClientError("BAD_REQUEST", "Only plugins can be shared here.");
        if (input.kind !== "skill") {
          await assertPersonalToolAllowed(deps.prisma, context.actor.spaceId, input.kind);
          await assertToolAllowed(deps.prisma, context.actor);
        }
        let source = input.source.trim();
        let config = input.config;
        let operationCount: number | undefined;
        let omittedOperationCount: number | undefined;
        const credential = input.credential?.trim() || undefined;
        if (
          credential &&
          credential.length >= 8 &&
          (source.includes(credential) || containsSecret(config, [credential]))
        ) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Put credentials only in the encrypted credential field",
          });
        }
        if (JSON.stringify(config).length > 2_000_000) {
          throw new ORPCError("BAD_REQUEST", { message: "Capability configuration is too large" });
        }
        if (
          credential &&
          input.kind !== "mcp" &&
          input.kind !== "api" &&
          input.kind !== "graphql"
        ) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Credentials are only accepted for MCP, API, and GraphQL tool sources",
          });
        }
        if (input.kind === "mcp") {
          ({ source, config } = applyMcpSourcePreset(source, config));
          const verified = await verifyMcpInstall({
            source,
            config,
            credential,
            signal: context.signal,
            remote: deps.remoteConnectors,
            allowPrivateEndpoint: mayUsePrivateEndpoint(deps),
          });
          config = verified.config;
        }
        if (input.kind === "api") {
          const prepared = await prepareApiInstall({
            source,
            config,
            credential,
            signal: context.signal,
            remote: deps.remoteConnectors,
            allowPrivateEndpoint: mayUsePrivateEndpoint(deps),
          });
          source = prepared.source;
          config = prepared.config;
          operationCount = prepared.operationCount;
          omittedOperationCount = prepared.omittedOperationCount;
        }
        if (input.kind === "graphql") {
          const prepared = await prepareGraphqlInstall({
            source,
            config,
            credential,
            signal: context.signal,
            remote: deps.remoteConnectors,
            allowPrivateEndpoint: mayUsePrivateEndpoint(deps),
          });
          source = prepared.source;
          config = prepared.config;
        }
        const install = await persistCapabilityInstall(context.actor, {
          kind: input.kind,
          name: input.name,
          source,
          config,
          credential,
          operationId: "capabilities.install",
          signal: context.signal,
        });
        return { ...install, operationCount, omittedOperationCount };
      }),
      pluginPreview: authed.capabilities.pluginPreview.handler(async ({ context, input }) => {
        try {
          const preview = await previewPluginInstall({
            source: input.source,
            signal: context.signal,
            fetcher: deps.pluginRepoFetcher,
            previewOnly: true,
          });
          for (const server of preview.mcpServers) {
            await assertMcpRemoteEndpoint(server.endpoint, deps);
          }
          // Browse lists only plugins that install everything they run; one that turns out partial leaves it.
          if (installsInPart(preview)) pluginMarketplace.markUnreadable(input.source);
          else pluginMarketplace.clearUnreadable(input.source);
          const dto = pluginPreviewDto(preview);
          // A server whose plugin sends its own headers already authenticates without OAuth.
          const mcpServers = await mapConcurrent(dto.mcpServers, 4, async (server) => {
            if (server.staticHeaderKeys.length) return server;
            const inspected = await inspectOAuth(server.endpoint, context.signal);
            return {
              ...server,
              ...(inspected.oauthClientRequired ? { oauthClientRequired: true } : {}),
              ...(inspected.authorizationServer
                ? { oauthAuthorizationServer: inspected.authorizationServer }
                : {}),
            };
          });
          return {
            ...dto,
            mcpServers,
            pinnedSource: `${preview.source.gitUrl}@${preview.resolvedSha}${preview.source.subdir ? `#${preview.source.subdir}` : ""}`,
            installedSource: `${preview.source.gitUrl}${preview.source.subdir ? `#${preview.source.subdir}` : ""}`,
          };
        } catch (error) {
          // An endpoint the plugin names that is refused is about the plugin too.
          if (!(error instanceof ConnectionSetupError))
            rethrowUnlessPluginSourceFailed(error, context.signal);
          // Only content we can't support leaves browse; a slow or failing host is retried.
          if (!isTransientFetchError(error)) pluginMarketplace.markUnreadable(input.source);
          throw new ClientError(
            "BAD_REQUEST",
            error instanceof ConnectionSetupError
              ? error.message
              : pluginSourceErrorMessage(
                  error,
                  "Could not preview a supported plugin from this repository",
                ),
          );
        }
      }),
      remove: authed.capabilities.remove.handler(async ({ context, input }) => {
        await removeInstall(context.actor, input.id);
        return { ok: true as const };
      }),
      pluginParts: authed.capabilities.pluginParts.handler(async ({ context, input }) => {
        let notify: Array<{ threadId: string; seq: number }> = [];
        const install = await setPluginParts(
          {
            prisma: deps.prisma,
            secrets: deps.secrets,
            fetcher: deps.pluginRepoFetcher,
            onOrganizationChange,
            assertEndpoint: (endpoint) => assertMcpRemoteEndpoint(endpoint, deps),
            inspectOAuth,
            removeServers: async (tx, servers) => {
              notify = await removeMcpServersInTransaction(tx, context.actor, servers);
            },
          },
          context.actor,
          input,
          context.signal,
        );
        for (const event of notify) await deps.events.notify(event.threadId, event.seq);
        if (!install) await removeInstall(context.actor, input.id);
        else if (!install.organization) signalSpaceCapabilities(deps.events, context.actor.spaceId);
        return { install };
      }),
    },
  };
}
