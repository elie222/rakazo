export const message =
  "Read shared runtime environment variables once through runRuntimeEnvFromProcess (packages/adapters/src/runs/assembly/run-runtime.ts), mcpStdioOptionsFromEnv (packages/adapters/src/mcp/mcp-connector.ts), or messagingEnvFromProcess (packages/adapters/src/messaging/messaging-platforms.ts) instead of re-parsing process.env.";

export const include = ["{apps,packages}/**/*.{ts,tsx,mts}"];

export const exclude = ["**/*.{test,spec}.*", "**/test-*", "packages/testkit/**"];

const RUN_RUNTIME = "packages/adapters/src/runs/assembly/run-runtime.ts";
const MCP_CONNECTOR = "packages/adapters/src/mcp/mcp-connector.ts";
const MESSAGING_PLATFORMS = "packages/adapters/src/messaging/messaging-platforms.ts";

/** Each shared runtime variable has exactly one file that parses it. */
const OWNER_BY_VAR = {
  MCP_ALLOW_PRIVATE_ENDPOINT: RUN_RUNTIME,
  MCP_STDIO_ENABLED: RUN_RUNTIME,
  MCP_STDIO_ALLOWED_COMMANDS: RUN_RUNTIME,
  MCP_OAUTH_DEFAULT_CLIENTS: RUN_RUNTIME,
  BROWSER_SYNC_ENABLED: RUN_RUNTIME,
  PIPEDREAM_CLIENT_ID: RUN_RUNTIME,
  PIPEDREAM_CLIENT_SECRET: RUN_RUNTIME,
  PIPEDREAM_PROJECT_ID: RUN_RUNTIME,
  PIPEDREAM_ENVIRONMENT: RUN_RUNTIME,
  INBOUND_EMAIL_DOMAIN: RUN_RUNTIME,
  TEAM_CHAT_JUDGE_PROVIDER: RUN_RUNTIME,
  TEAM_CHAT_JUDGE_MODEL: RUN_RUNTIME,
  INTEGRATIONS_CATALOG_URL: RUN_RUNTIME,
  COMPOSIO_API_KEY: RUN_RUNTIME,
  EXPO_ACCESS_TOKEN: RUN_RUNTIME,
  PUSH_PREVIEWS_ENABLED: RUN_RUNTIME,
  USER_DEVICES_ENABLED: RUN_RUNTIME,
  BOT_EMAIL_SMTP_URL: RUN_RUNTIME,
  MESSAGING_OPEN_SIGNUP: RUN_RUNTIME,
  SANDBOX_SUPERVISOR_URL: RUN_RUNTIME,
  EXPERIMENTS: RUN_RUNTIME,
  WAKEUP_DRIVER: RUN_RUNTIME,
  MCP_STDIO_INSTALL_TIMEOUT_MS: MCP_CONNECTOR,
  MCP_STDIO_STARTUP_TIMEOUT_MS: MCP_CONNECTOR,
  MCP_STDIO_IDLE_MS: MCP_CONNECTOR,
  MCP_DISCOVERY_TIMEOUT_MS: MCP_CONNECTOR,
  SLACK_CLIENT_ID: MESSAGING_PLATFORMS,
  SLACK_CLIENT_SECRET: MESSAGING_PLATFORMS,
};

/** Also parsed in run-runtime.ts, so API and worker composition roots must not re-read them. */
const COMPOSITION_ROOT_FILES = new Set(["apps/api/src/env.ts", "apps/worker/src/index.ts"]);
const COMPOSITION_ROOT_ONLY_IN_RUN_RUNTIME = new Set([
  "DATA_DIR",
  "CURSOR_API_KEY",
  "AGENT_RUNTIME",
]);

const ALL_VARS = [...Object.keys(OWNER_BY_VAR), ...COMPOSITION_ROOT_ONLY_IN_RUN_RUNTIME];
const ENV_READ = new RegExp(
  `(?:\\.\\s*|\\[\\s*["'])(${ALL_VARS.join("|")})(?:\\b|["']\\s*\\])`,
  "g",
);

export function count(text, file) {
  const hits = [];
  const seenInOwner = new Set();
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index];
    ENV_READ.lastIndex = 0;
    for (const match of lineText.matchAll(ENV_READ)) {
      const name = match[1];
      const owner = OWNER_BY_VAR[name];
      if (owner) {
        if (file !== owner) {
          hits.push({ line: index + 1, text: `${name} is owned by ${owner}` });
        } else if (seenInOwner.has(name)) {
          hits.push({ line: index + 1, text: `${name} is read more than once in ${owner}` });
        } else {
          seenInOwner.add(name);
        }
      } else if (COMPOSITION_ROOT_FILES.has(file)) {
        hits.push({ line: index + 1, text: `${name} is owned by ${RUN_RUNTIME}` });
      }
    }
  }
  return hits;
}
