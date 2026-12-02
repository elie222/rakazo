import { APP_URL, SITE_URL } from "./site";

export const MCP_SERVER_URL = `${APP_URL}/api/mcp`;
export const MCP_SERVER_CARD_PATH = "/.well-known/mcp/server-card.json";
export const OPENAPI_URL = `${APP_URL}/api/v1/openapi.json`;
const API_DOCS_URL = `${SITE_URL}/docs/bot-api/`;
const CLI_URL = "https://www.npmjs.com/package/@rakazo/cli";

/** Describes the hosted MCP server for clients that look it up before connecting. */
export const mcpServerCard = {
  $schema: "https://static.modelcontextprotocol.io/schemas/mcp-server-card/v1.json",
  version: "1.0",
  serverInfo: { name: "rakazo", title: "Rakazo", version: "1.0.0" },
  description: "Hand work to your Rakazo bots: list them, start tasks, and answer their questions.",
  documentationUrl: API_DOCS_URL,
  transport: { type: "streamable-http", endpoint: MCP_SERVER_URL },
  capabilities: { tools: {} },
  authentication: { required: true, schemes: ["oauth2", "bearer"] },
};

/** RFC 9727 API catalog: where the public API is described and documented. */
export const apiCatalog = {
  linkset: [
    {
      anchor: `${APP_URL}/api/v1`,
      "service-desc": [{ href: OPENAPI_URL, type: "application/openapi+json" }],
      "service-doc": [{ href: API_DOCS_URL, type: "text/html" }],
    },
  ],
};

export const AGENT_INTEGRATION_MARKDOWN = `## Use Rakazo from another agent

- MCP server: \`${MCP_SERVER_URL}\`, over Streamable HTTP. Sign in with OAuth, or send an API key as \`Authorization: Bearer <key>\`. [Server card](${SITE_URL}${MCP_SERVER_CARD_PATH}).
- [OpenAPI](${OPENAPI_URL}): the task API and the OpenAI-compatible chat endpoint at \`${APP_URL}/api/v1\`.
- [CLI](${CLI_URL}): \`npm install --global @rakazo/cli\`.
- [API, MCP and CLI guide](${API_DOCS_URL}) ([Markdown](${SITE_URL}/docs/bot-api.md)).
`;

export const agentIntegrationCatalogEntries = [
  {
    identifier: "urn:air:rakazo.com:mcp:server",
    displayName: "Rakazo MCP server",
    type: "application/json",
    url: `${SITE_URL}${MCP_SERVER_CARD_PATH}`,
    description: `Server card for the Streamable HTTP MCP server at ${MCP_SERVER_URL}.`,
  },
  {
    identifier: "urn:air:rakazo.com:api:openapi",
    displayName: "Rakazo API",
    type: "application/openapi+json",
    url: OPENAPI_URL,
    description: "OpenAPI description of the task API and the OpenAI-compatible chat endpoint.",
  },
];
