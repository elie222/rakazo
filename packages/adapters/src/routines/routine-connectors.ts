import type {
  AdapterContext,
  ConnectorCatalogItem,
  ManagedConnectorProvider,
} from "@rakazo/adapter-kit";
import type { McpSourcePreset, RoutineWatch } from "@rakazo/contracts";
import {
  connectorKindFromToolName,
  deadlineSignal,
  FEATURED_CONNECTOR_ALIASES,
  FEATURED_CONNECTOR_IDS,
  FEATURED_CONNECTOR_LABELS,
  featuredConnectorProvidersMatch,
  matchConnectedAppCatalog,
  matchFeaturedConnectorId,
  mcpSourcePresetsFor,
  messagingProviderName,
  normalizeConnectorKey,
  withAbort,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  connectionIn,
  connectionListIn,
  personalOrOrganizationItemIn,
  runAsSystem,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { appendPresetsOutsideCatalog, mcpPresetCatalogItems } from "../integrations/connect-app.js";
import type { McpOAuthBroker } from "../mcp/mcp-oauth.js";

type RoutineConnectorCheckInput = {
  name?: string;
  prompt?: string;
  messageProvider?: string | null;
  watch?: RoutineWatch | null;
  /** A GitHub repo webhook trigger, which delivers its events without a connected app. */
  githubEnabled?: boolean;
};

type RoutineConnectorActor = {
  spaceId: string;
  userId: string;
  organizationId?: string | null;
};

export interface CheckRoutineConnectorsDeps {
  prisma: PrismaClient;
  connectors?: { managedProviders?(): ManagedConnectorProvider[] };
  mcpOAuth?: Pick<McpOAuthBroker, "summaryFor">;
  mcpSourcePresets?: () => Promise<McpSourcePreset[]>;
  messaging?: {
    providers?: readonly string[];
    resolveProviders?: () => Promise<readonly string[]>;
    chatApps?: () => readonly string[];
    surface?: { platforms?: () => readonly { provider: string }[] };
    channelBot?: { botId: string; carries(provider: string): boolean };
  };
  env?: { webOrigin?: string };
}

type Requirement = {
  key: string;
  name: string;
  status: "connected" | "missing" | "needs_reconnect" | "pending" | "unavailable";
  connectableViaAppTool?: boolean;
};

type CheckResult = { ready: boolean; connectors: Requirement[] };

const KNOWN_APPS: readonly { slug: string; name: string; terms: readonly string[] }[] = [
  ...FEATURED_CONNECTOR_IDS.map((id) => ({
    slug: id,
    name: FEATURED_CONNECTOR_LABELS[id],
    terms: FEATURED_CONNECTOR_ALIASES[id],
  })),
  { slug: "github", name: "GitHub", terms: ["github"] },
  { slug: "linear", name: "Linear", terms: ["linear"] },
  { slug: "jira", name: "Jira", terms: ["jira"] },
  { slug: "confluence", name: "Confluence", terms: ["confluence"] },
  { slug: "google-docs", name: "Google Docs", terms: ["google docs"] },
  { slug: "google-sheets", name: "Google Sheets", terms: ["google sheets"] },
];

/** Wording that changes something on GitHub, which its webhook alone cannot do. */
const GITHUB_ACTION = new RegExp(
  [
    String.raw`\b(?:comment|reply) on\b`,
    String.raw`\b(?:close|reopen|merge|approve|assign|lock|unlock)\b`,
    String.raw`\blabel (?:it|them|each|every|all|new|the|this|that|these|those)\b`,
    String.raw`\b(?:add|apply|remove|set)\b[^.\n]{0,40}\blabels?\b`,
    String.raw`\brequest (?:a )?reviews?\b`,
    String.raw`\bpush (?:to|a|the)\b`,
    String.raw`\b(?:open|create|file|raise|update|edit)\b[^.\n]{0,40}\b(?:issues?|pull requests?|prs?|branch(?:es)?|releases?|comments?)\b`,
  ].join("|"),
  "gi",
);

/** Words an instruction's verb can follow inside its clause. */
const INSTRUCTION_LEAD = new Set([
  "and",
  "then",
  "to",
  "please",
  "also",
  "just",
  "should",
  "must",
  "will",
  "can",
  "always",
  "automatically",
  "immediately",
]);

/** Whether the routine asks to change something on GitHub rather than in another named app. */
function actsOnGithub(text: string): boolean {
  const otherTerms = KNOWN_APPS.filter((app) => !sameProvider(app.slug, "github")).flatMap(
    (app) => app.terms,
  );
  for (const match of text.matchAll(GITHUB_ACTION)) {
    const start = match.index ?? 0;
    // An instruction starts its clause or follows a word like "and" or "please"; the same word
    // after "each", "request" or "they" describes an incoming event instead.
    const clause =
      text
        .slice(0, start)
        .split(/[.,;:!?\n]/)
        .at(-1)
        ?.trim() ?? "";
    const before = clause.split(/\s+/).at(-1)?.toLowerCase() ?? "";
    if (clause && !INSTRUCTION_LEAD.has(before)) continue;
    // "when they merge and close it" still describes the event, but "if it is spam then close
    // it" asks for the action once its condition holds.
    const condition = clause.split(/\bthen\b/i).at(-1) ?? "";
    if (
      before === "and" &&
      /\b(?:when|whenever|after|once|if|before|until|while)\b/i.test(condition)
    )
      continue;
    // The action's own object, up to where the sentence turns to something else.
    const object =
      text.slice(start, start + match[0].length + 30).split(/[.,;:\n]|\s(?:and|then)\s/i)[0] ?? "";
    if (!otherTerms.some((term) => hasTerm(object, term))) return true;
  }
  return false;
}

const keyOf = (v: string) => matchFeaturedConnectorId(v) ?? normalizeConnectorKey(v);
const sameProvider = (a: string, b: string) =>
  keyOf(a) === keyOf(b) || featuredConnectorProvidersMatch(a, b);
const hasTerm = (text: string, term: string) =>
  new RegExp(
    `(?<![A-Za-z0-9@._/-])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_-])`,
    "i",
  ).test(text);

async function checkMessaging(
  deps: Pick<CheckRoutineConnectorsDeps, "prisma" | "messaging">,
  actor: RoutineConnectorActor,
  botId: string,
  provider: string,
): Promise<Requirement["status"]> {
  if (!deps.messaging) return "unavailable";
  const providers =
    (await deps.messaging.resolveProviders?.()) ??
    deps.messaging.providers ??
    deps.messaging.surface?.platforms?.().map((p) => p.provider) ??
    deps.messaging.chatApps?.() ??
    [];
  if (!providers.includes(provider)) return "unavailable";
  const [identity, room, install] = await Promise.all([
    typeof deps.prisma.messagingIdentity?.findFirst === "function"
      ? runAsSystem("check bot messaging link for routine", () =>
          deps.prisma.messagingIdentity.findFirst({
            where: { userId: actor.userId, botId, provider },
            select: { id: true },
          }),
        )
      : null,
    typeof deps.prisma.externalConversation?.findFirst === "function"
      ? deps.prisma.externalConversation.findFirst({
          where: { spaceId: actor.spaceId, botId, provider },
          select: { id: true },
        })
      : null,
    typeof deps.prisma.messagingInstallation?.findFirst === "function"
      ? runAsSystem("check workspace messaging installation for routine", () =>
          deps.prisma.messagingInstallation.findFirst({
            where: { spaceId: actor.spaceId, botId, provider },
            select: { id: true },
          }),
        )
      : null,
  ]);
  return identity ||
    room ||
    install ||
    (deps.messaging.channelBot?.botId === botId && deps.messaging.channelBot.carries(provider))
    ? "connected"
    : "missing";
}

/** Check whether every connector a routine's triggers or prompt names is connected. */
export async function checkRoutineConnectors(
  deps: CheckRoutineConnectorsDeps,
  mcpOAuth: Pick<McpOAuthBroker, "summaryFor"> | undefined,
  actor: RoutineConnectorActor,
  botId: string,
  input: RoutineConnectorCheckInput,
  requestSignal?: AbortSignal,
): Promise<CheckResult> {
  const text = [input.name?.trim(), input.prompt?.trim()].filter(Boolean).join("\n");
  const msg = input.messageProvider?.trim().toLowerCase();
  const watch = input.watch ?? null;
  if (!text && !msg && watch?.kind !== "mcp" && watch?.kind !== "tool") {
    return { ready: true, connectors: [] };
  }

  const oauth = mcpOAuth ?? deps.mcpOAuth;
  const providers = deps.connectors?.managedProviders?.() ?? [];
  const signal = deadlineSignal(3_000, requestSignal);
  const ctx: AdapterContext = {
    operationId: "routines.checkConnectors",
    traceId: "routines.checkConnectors",
    spaceId: actor.spaceId,
    userId: actor.userId,
    ...(actor.organizationId ? { organizationId: actor.organizationId } : {}),
    signal,
  };
  const fallbackPresets = () =>
    mcpSourcePresetsFor(
      deps.env?.webOrigin || "http://localhost",
      providers.map((p) => p.describe().id),
    );
  const presets = deps.mcpSourcePresets
    ? ((await bestEffort("load MCP presets for routine check", deps.mcpSourcePresets())) ??
      fallbackPresets())
    : fallbackPresets();
  const hasMcp = typeof deps.prisma.mcpServer?.findMany === "function";
  const hasInstalls = typeof deps.prisma.capabilityInstall?.findMany === "function";

  const [connections, servers, assignments, managedCatalog] = await Promise.all([
    typeof deps.prisma.connection?.findMany === "function"
      ? (async () =>
          deps.prisma.connection.findMany({
            where:
              typeof deps.prisma.space?.findFirst === "function"
                ? await connectionListIn(deps.prisma, actor)
                : connectionIn(actor),
            select: { provider: true, status: true },
          }))()
      : Promise.resolve([]),
    hasMcp
      ? deps.prisma.mcpServer.findMany({
          where: personalOrOrganizationItemIn(actor),
          select: {
            id: true,
            slug: true,
            name: true,
            transport: true,
            secretId: true,
            allBots: true,
            enabled: true,
            healthStatus: true,
            spaceId: true,
          },
        })
      : Promise.resolve([]),
    typeof deps.prisma.botMcpServer?.findMany === "function"
      ? deps.prisma.botMcpServer.findMany({
          where: { spaceId: actor.spaceId, userId: actor.userId, botId },
          select: { serverId: true },
        })
      : Promise.resolve([]),
    providers.length > 0
      ? Promise.all(
          providers.map(
            async (p) =>
              (await bestEffort(
                "load managed connector catalog for routine check",
                withAbort(p.catalog(ctx), signal),
              )) ?? [],
          ),
        ).then((lists) => lists.flat())
      : Promise.resolve([] as ConnectorCatalogItem[]),
  ]);

  const assignedIds = new Set(assignments.map((r) => r.serverId));
  // An MCP server only serves the routine's bot when it is on every bot or assigned to this one.
  const presetCatalog =
    hasMcp && hasInstalls && presets.length > 0
      ? await mcpPresetCatalogItems(
          deps.prisma,
          actor,
          presets,
          (server) => server.allBots || assignedIds.has(server.id),
        )
      : [];
  const allCatalog = appendPresetsOutsideCatalog(managedCatalog, presetCatalog);
  const connectors: Requirement[] = [];
  const seen = new Set<string>();
  const push = (r: Requirement) => {
    if (!seen.has(r.key)) {
      seen.add(r.key);
      connectors.push(r);
    }
  };

  if (msg) {
    seen.add(`app:${keyOf(msg)}`);
    push({
      key: `messaging:${msg}`,
      name: messagingProviderName(msg),
      status: await checkMessaging(deps, actor, botId, msg),
    });
  }

  const checkMcp = async (serverId?: string, slug?: string) => {
    const srv = serverId
      ? servers.find((s) => s.id === serverId)
      : servers.find((s) => slug && keyOf(s.slug) === keyOf(slug));
    const key = serverId ? `mcp_server:${serverId}` : `mcp_slug:${keyOf(slug ?? "server")}`;
    if (!srv?.enabled)
      return push({ key, name: srv?.name ?? slug ?? "MCP server", status: "missing" });
    const summary = oauth
      ? await bestEffort(
          "read MCP OAuth summary for routine check",
          oauth.summaryFor(srv as never, actor),
        )
      : undefined;
    const status =
      summary?.status === "reconnect" || srv.healthStatus === "error"
        ? "needs_reconnect"
        : srv.allBots || assignedIds.has(srv.id)
          ? "connected"
          : "missing";
    push({ key, name: srv.name, status });
  };

  if (watch?.kind === "mcp" && watch.mcpEvent) await checkMcp(watch.mcpEvent.serverId);
  if (watch?.kind === "tool" && watch.tool) {
    const tool = watch.tool.trim();
    if (tool.startsWith("mcp__")) await checkMcp(undefined, tool.slice(5).split("__")[0]);
    else {
      const kind = connectorKindFromToolName(
        tool,
        allCatalog.map((c) => c.slug),
      );
      if (kind && kind !== "mcp" && kind !== "installed") {
        const app = KNOWN_APPS.find((a) => sameProvider(a.slug, kind));
        if (app) checkApp(app.slug, app.name);
      }
    }
  }

  function checkApp(slug: string, fallbackName: string) {
    const key = `app:${keyOf(slug)}`;
    if (seen.has(key)) return;
    const item =
      matchConnectedAppCatalog(allCatalog, slug) ??
      matchConnectedAppCatalog(allCatalog, fallbackName);
    const rows = connections.filter(
      (r) => sameProvider(r.provider, slug) && r.status !== "revoked",
    );
    const name = item?.name ?? fallbackName;
    if (item?.connected || rows.some((r) => r.status === "connected")) {
      return push({ key, name, status: "connected" });
    }
    const status = rows.some((r) => r.status === "error")
      ? "needs_reconnect"
      : rows.some((r) => r.status === "pending")
        ? "pending"
        : "missing";
    push({ key, name, status, connectableViaAppTool: Boolean(item) });
  }

  if (text) {
    for (const app of KNOWN_APPS) {
      // GitHub's webhook delivers its events without the app, but changing anything on GitHub
      // still needs it, so a webhook routine asks for GitHub only when it acts there.
      if (input.githubEnabled && sameProvider(app.slug, "github")) {
        if (actsOnGithub(text)) checkApp(app.slug, app.name);
        continue;
      }
      if (app.terms.some((term) => hasTerm(text, term))) checkApp(app.slug, app.name);
    }
  }

  return { ready: connectors.every((c) => c.status === "connected"), connectors };
}

export function formatMissingConnectorsMessage(missing: readonly Requirement[]): string {
  const names = missing.map((item) => item.name);
  const list =
    names.length <= 1
      ? (names[0] ?? "required connectors")
      : names.length === 2
        ? `${names[0]} and ${names[1]}`
        : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
  const verb = missing.every((item) => item.status === "needs_reconnect") ? "Reconnect" : "Connect";
  return `${verb} ${list} before saving this active routine.`;
}

export function formatChatMissingConnectorsRefusal(
  check: CheckResult,
  options?: { canConnectApp?: boolean },
): string | undefined {
  if (check.ready) return undefined;
  const missing = check.connectors.filter((c) => c.status !== "connected");
  if (missing.length === 0) return undefined;
  const base = formatMissingConnectorsMessage(missing);
  const connectable = missing
    .filter((c) => c.connectableViaAppTool && c.status !== "unavailable")
    .map((c) => c.name);
  if (connectable.length > 0 && options?.canConnectApp !== false) {
    return `${base} Call connect_app for ${connectable.join(", ")} first (or guide the user to connect it in Integrations), then retry saving the routine once connected.`;
  }
  return `${base} Guide the user to connect or enable it in Integrations before saving the routine.`;
}
