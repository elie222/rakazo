import type {
  CapabilityInstall,
  McpServer,
  McpServerConnection,
  SpaceNavigation,
} from "@rakazo/contracts";
import { mcpServerConnection } from "@rakazo/contracts";
import {
  addedMcpEndpoints,
  customMcpServerInput,
  installedPluginParts,
} from "@rakazo/core/app-catalog";
import type { Result, Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rethrowBake, rpc } from "../api/client.ts";
import { initial } from "../common/initial.ts";

type OwnedRow = Result<"owned">["rows"][number];

const STATUS: Record<McpServerConnection, { label: string; tone: string }> = {
  disabled: { label: "Disabled", tone: "" },
  needs_client: { label: "Needs an OAuth client ID", tone: "warning" },
  needs_sign_in: { label: "Needs sign-in", tone: "warning" },
  not_working: { label: "Not working", tone: "destructive" },
  connected: { label: "Connected", tone: "success" },
  not_connected: { label: "Not connected", tone: "" },
};

export function serverStatus(server: McpServer) {
  return STATUS[mcpServerConnection(server)];
}

export function serverRow(server: McpServer): OwnedRow {
  const { label, tone } = serverStatus(server);
  return {
    kind: "server",
    id: server.id,
    source: "",
    name: server.name,
    initial: initial(server.name),
    detail: server.organization ? `Organization, ${label.toLowerCase()}` : label,
    tone,
  };
}

const SOURCE_KINDS = new Set(["mcp", "api", "graphql"]);

export function sourceKindLabel(kind: string): string {
  return kind === "api" ? "OpenAPI" : kind === "graphql" ? "GraphQL" : "MCP";
}

function pluginDetail(install: CapabilityInstall, servers: McpServer[]): string {
  if (install.organization) return "Organization";
  const count = servers.filter((server) => server.installId === install.id).length;
  if (!installedPluginParts(install.config).includes("connector") || count === 0) return "Skills";
  return count === 1 ? "1 connector" : `${count} connectors`;
}

export function isToolSource(install: CapabilityInstall): boolean {
  return SOURCE_KINDS.has(install.kind);
}

const NOT_OWNED: Result<"owned"> = {
  spaceId: "",
  loaded: false,
  failed: false,
  rows: [],
  options: [],
  stdio: false,
  endpoints: [],
};

const NO_SOURCE: Result<"toolSource"> = {
  loaded: false,
  found: false,
  name: "",
  kind: "",
  source: "",
  everywhere: false,
  manageable: false,
  availability: { allSpaces: false, spaceIds: [], choices: [] },
};

export function installReachesOtherSpaces(install: CapabilityInstall): boolean {
  return (
    Boolean(install.organization) ||
    Boolean(install.availability?.allSpaces) ||
    (install.availability?.spaceIds.length ?? 0) > 1
  );
}

export function installAvailability(
  install: CapabilityInstall,
  spaces: SpaceNavigation["spaces"],
): Result<"toolSource">["availability"] {
  return {
    allSpaces: install.availability?.allSpaces ?? false,
    spaceIds: install.availability?.spaceIds ?? [],
    choices:
      install.availability && !install.organization && install.manageable !== false
        ? spaces.map(({ id: key, name: title }) => ({ key, title }))
        : [],
  };
}

export const ownedSources: Pick<
  Sources,
  "owned" | "toolSource" | "setInstallAvailability" | "removeInstall" | "addToolSource"
> = {
  // What the person added beyond the catalog: plugins, saved MCP servers and tool sources, and
  // what the add menu offers on this server.
  owned: async ([signedIn, spaceId], store) => {
    if (!signedIn || !spaceId) return NOT_OWNED;
    const scope = { space: spaceId };
    try {
      const [servers, installs, presets, me] = await Promise.all([
        rpc(store, "mcp/servers/list", undefined, scope),
        rpc(store, "capabilities/list", undefined, scope),
        rpc(store, "capabilities/sourcePresets", undefined, scope).catch(() => []),
        rpc(store, "me", {}, scope),
      ]);
      const sources = installs.filter(isToolSource);
      const endpoints = addedMcpEndpoints(sources, servers);
      const rows: OwnedRow[] = [
        ...installs
          .filter((install) => install.kind === "plugin")
          .map((install) => ({
            kind: "plugin",
            id: install.id,
            source: install.source,
            name: install.name,
            initial: initial(install.name),
            detail: pluginDetail(install, servers),
            tone: "",
          })),
        ...servers.filter((server) => !server.installId).map(serverRow),
        ...sources.map((source) => ({
          kind: "source",
          id: source.id,
          source: "",
          name: source.name,
          initial: initial(source.name),
          detail: sourceKindLabel(source.kind),
          tone: "",
        })),
      ];
      return {
        spaceId,
        loaded: true,
        failed: false,
        rows,
        options: [
          { key: "mcp", label: "MCP server", kind: "mcp", preset: "", signIn: false },
          { key: "api", label: "OpenAPI", kind: "api", preset: "", signIn: false },
          { key: "graphql", label: "GraphQL", kind: "graphql", preset: "", signIn: false },
          { key: "github", label: "From GitHub", kind: "github", preset: "", signIn: false },
          // A preset already added is not offered again.
          ...presets
            .filter(({ url }) => !url || !endpoints.has(url))
            .map((preset) => ({
              key: `preset:${preset.id}`,
              label: preset.name,
              kind: "preset",
              preset: preset.id,
              signIn: preset.signIn === true,
            })),
        ],
        stdio: me.mcpStdioEnabled === true,
        endpoints: [...endpoints],
      };
    } catch (error) {
      rethrowBake(error);
      return { ...NOT_OWNED, spaceId, loaded: true, failed: true };
    }
  },

  toolSource: async ([spaceId, id], store) => {
    if (!spaceId || !id) return NO_SOURCE;
    const scope = { space: spaceId };
    const [installs, spaces] = await Promise.all([
      rpc(store, "capabilities/list", undefined, scope),
      rpc(store, "spaces/list", {}, scope),
    ]);
    const source = installs.find((install) => install.id === id && isToolSource(install));
    if (!source) return { ...NO_SOURCE, loaded: true };
    return {
      loaded: true,
      found: true,
      name: source.name,
      kind: sourceKindLabel(source.kind),
      source: source.source,
      everywhere: installReachesOtherSpaces(source),
      manageable: source.manageable !== false,
      availability: installAvailability(source, spaces.spaces),
    };
  },

  setInstallAvailability: async ([spaceId, id, allSpaces, spaceIds], store) => {
    let availableHere = true;
    const result = await reply(async () => {
      const saved = await rpc(
        store,
        "availability/set",
        { kind: "install", id, allSpaces, spaceIds },
        { space: spaceId },
      );
      availableHere = saved.allSpaces || saved.spaceIds.includes(spaceId);
    });
    return { ...result, availableHere };
  },

  removeInstall: ([spaceId, id], store) =>
    reply(async () => {
      await rpc(store, "capabilities/remove", { id }, { space: spaceId });
    }),

  // An OpenAPI or GraphQL source, a custom MCP source, or a preset, added by its address. `auth`
  // is "none", "bearer" or "header"; the credential is sent once and never kept here. A preset that
  // signs the person in is added as an MCP server, whose id it answers so its sign-in can start.
  addToolSource: async ([spaceId, kind, name, url, auth, header, credential, preset], store) => {
    let id = "";
    const result = await reply(async () => {
      const source = url.trim();
      if (!preset && !source) throw new Refusal("Enter the address.");
      const scope = { space: spaceId };
      const presets = preset
        ? await rpc(store, "capabilities/sourcePresets", undefined, scope)
        : [];
      const chosen = presets.find((entry) => entry.id === preset);
      if (preset && !chosen) throw new Refusal("This server no longer offers it.");
      if (chosen?.signIn) {
        const endpoint = source || chosen.url || "";
        const created = await rpc(
          store,
          "mcp/servers/create",
          customMcpServerInput(name.trim() || chosen.name, endpoint),
          scope,
        );
        id = created.id;
        return;
      }
      const authConfig =
        auth === "header" ? { type: "header", name: header.trim() } : { type: auth };
      await rpc(
        store,
        "capabilities/install",
        {
          kind: chosen ? "mcp" : (kind as "mcp" | "api" | "graphql"),
          name:
            name.trim() ||
            chosen?.name ||
            (kind === "graphql" ? "GraphQL" : kind === "api" ? "OpenAPI" : "Custom connector"),
          source: source || chosen?.url || "",
          credential: (auth !== "none" && credential.trim()) || undefined,
          config: chosen
            ? { preset: chosen.id }
            : kind === "api"
              ? { openApi: true, auth: authConfig }
              : kind === "graphql"
                ? { auth: authConfig }
                : { preset: "custom", auth: authConfig },
        },
        scope,
      );
    });
    return { ...result, id, url: "" };
  },
};
