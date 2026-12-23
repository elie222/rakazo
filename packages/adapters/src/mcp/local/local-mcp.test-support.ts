import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LocalMcpPrompts, LocalMcpReview } from "./local-mcp-host.js";
import { createLocalMcpHost } from "./local-mcp-host.js";
import type { LocalMcpStorage } from "./local-mcp-store.js";

/** A stdio server whose handles live only in its process, like an app that numbers what it opens. */
const SERVER_SOURCE = `
const { appendFileSync } = require("node:fs");
appendFileSync(process.env.LAUNCH_LOG, JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env), pid: process.pid }) + "\\n");
const handles = new Map();
const object = { type: "object" };
const read = { readOnlyHint: true };
const tools = [
  { name: "open_item", inputSchema: { ...object, properties: { title: { type: "string" } }, required: ["title"] } },
  { name: "read_item", inputSchema: { ...object, properties: { handle: { type: "string" } }, required: ["handle"] }, annotations: read },
  { name: "get_secret", description: "Uses " + process.env.DEMO_TOKEN + " in " + process.env.DEMO_MODE, inputSchema: object, annotations: read },
  { name: "get_large", inputSchema: object, annotations: read },
  { name: "get_never", inputSchema: object, annotations: read },
  { name: "crash", inputSchema: object },
];
const text = (value) => ({ content: [{ type: "text", text: value }] });
function call({ name, arguments: args }) {
  if (name === "open_item") {
    const handle = "item-" + (handles.size + 1);
    handles.set(handle, args.title);
    return text(handle);
  }
  if (name === "read_item") {
    return handles.has(args.handle) ? text(handles.get(args.handle)) : { ...text("unknown handle"), isError: true };
  }
  if (name === "get_secret") return text("token " + process.env.DEMO_TOKEN);
  if (name === "get_large") return text("x".repeat(5 * 1024 * 1024));
  if (name === "crash") process.exit(3);
}
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let buffer = "";
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
    const { id, method, params } = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (id === undefined || params?.name === "get_never") continue;
    if (method === "initialize")
      send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "demo", version: "1" } } });
    else if (method === "tools/list") send({ id, result: { tools } });
    else if (method === "tools/call") send({ id, result: call(params) });
    else send({ id, result: {} });
  }
});
`;

export const DEMO_TOKEN = "synthetic-demo-token";
export const DEMO_SCOPE = { spaceId: "space-1", threadId: "thread-1", botId: "bot-1" };

type Host = ReturnType<typeof createLocalMcpHost>;

/** A workspace with a synthetic config, and hosts that share its app-private storage. */
export async function localMcpFixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "rakazo-local-mcp-")));
  const workspace = path.join(root, "workspace");
  const config = path.join(workspace, ".mcp.json");
  const script = path.join(root, "server.cjs");
  const log = path.join(root, "launches.log");
  await mkdir(workspace);
  await writeFile(script, SERVER_SOURCE);
  await writeFile(log, "");
  let stored: string | null = null;
  const storage: LocalMcpStorage = {
    read: async () => stored,
    write: async (contents) => {
      stored = contents;
    },
  };
  const hosts: Host[] = [];
  const reviews: LocalMcpReview[] = [];
  const answers = {
    choose: async (): ReturnType<LocalMcpPrompts["chooseConfig"]> => ({
      path: workspace,
      folder: true,
    }),
    approve: async (_review: LocalMcpReview): ReturnType<LocalMcpPrompts["approve"]> => "allow",
  };
  const entry = (args: string[] = []) => ({
    command: process.execPath,
    args: [script, ...args],
    env: {
      LAUNCH_LOG: log,
      DEMO_TOKEN,
      DEMO_MODE: "production",
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    },
  });
  return {
    root,
    workspace,
    config,
    reviews,
    answers,
    entry,
    storage,
    writeConfig: (servers: Record<string, unknown>) =>
      writeFile(config, JSON.stringify({ mcpServers: servers })),
    async launches(): Promise<Array<{ args: string[]; env: string[]; pid: number }>> {
      const lines = (await readFile(log, "utf8")).split("\n").filter(Boolean);
      return lines.map((line) => JSON.parse(line));
    },
    host(options: Partial<Parameters<typeof createLocalMcpHost>[0]> = {}) {
      const host = createLocalMcpHost({
        identity: { userId: "user-1", deviceId: "device-1" },
        storage,
        prompts: {
          chooseConfig: () => answers.choose(),
          approve: (review) => {
            reviews.push(review);
            return answers.approve(review);
          },
        },
        system: {
          platform: process.platform,
          home: root,
          searchPath: [path.dirname(process.execPath)],
        },
        lostGraceMs: 0,
        ...options,
      });
      hosts.push(host);
      return host;
    },
    async close() {
      await Promise.all(hosts.map((host) => host.close()));
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
