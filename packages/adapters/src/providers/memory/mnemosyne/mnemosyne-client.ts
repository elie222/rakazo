import { sanitizeConnectorError } from "../../../integrations/connector-safety.js";
import type {
  SerenityConnectionConfig,
  SerenityNetworkDependencies,
} from "../../../memory/mcp-memory-endpoint.js";
import {
  mcpTextPayload,
  SERENITY_TIMEOUT_MS,
  toolCallIsError,
  withSerenityClient,
} from "../../../memory/mcp-memory-endpoint.js";

const MAX_BANK_RECALL = 100;
const MAX_TOOL_PAGES = 5;
const REQUIRED_TOOLS = ["mnemosyne_recall", "mnemosyne_remember", "mnemosyne_forget"];

/** A Mnemosyne MCP server is reached like any streamable-HTTP MCP endpoint; the token may be empty. */
export type MnemosyneConnectionConfig = SerenityConnectionConfig;
export type MnemosyneNetwork = SerenityNetworkDependencies;
type MnemosyneResult<T> = { ok: true; value: T } | { ok: false; error: string };

interface MnemosyneHit {
  id: string;
  content: string;
  score: number;
}

interface CallOptions {
  signal?: AbortSignal;
  network?: MnemosyneNetwork;
}

/** The shared MCP client names its product in a few messages; this connection is Mnemosyne. */
function detail(error: unknown, config: MnemosyneConnectionConfig): string {
  return sanitizeConnectorError(error, config.token ? [config.token] : []).replaceAll(
    "Serenity",
    "Mnemosyne",
  );
}

function failure(verb: string, error: unknown, config: MnemosyneConnectionConfig): string {
  return `Mnemosyne ${verb} failed: ${detail(error, config)}`;
}

function errorText(payload: unknown, fallback: string): string {
  if (typeof payload === "string" && payload.trim()) return payload.trim();
  const message =
    payload && typeof payload === "object" ? (payload as { error?: unknown }).error : undefined;
  return typeof message === "string" && message ? message : fallback;
}

async function callTool(
  config: MnemosyneConnectionConfig,
  name: string,
  args: Record<string, unknown>,
  options: CallOptions,
): Promise<unknown> {
  return withSerenityClient(
    config,
    options.signal,
    async (client, signal) => {
      const result = await client.callTool({ name, arguments: args }, undefined, {
        signal,
        timeout: SERENITY_TIMEOUT_MS,
      });
      const body = mcpTextPayload(result);
      if (toolCallIsError(result)) throw new Error(errorText(body, `${name} failed`));
      return body;
    },
    options.network,
  );
}

export async function probeMnemosyne(
  config: MnemosyneConnectionConfig,
  signal?: AbortSignal,
  network?: MnemosyneNetwork,
): Promise<MnemosyneResult<void>> {
  try {
    await withSerenityClient(
      config,
      signal,
      async (client, requestSignal) => {
        const missing = new Set(REQUIRED_TOOLS);
        let cursor: string | undefined;
        for (let page = 0; page < MAX_TOOL_PAGES && missing.size > 0; page++) {
          const listed = await client.listTools(cursor ? { cursor } : {}, {
            signal: requestSignal,
            timeout: SERENITY_TIMEOUT_MS,
          });
          for (const tool of listed.tools) missing.delete(tool.name);
          cursor = listed.nextCursor;
          if (!cursor) break;
        }
        const [absent] = missing;
        if (absent) throw new Error(`the server has no "${absent}" tool`);
      },
      network,
    );
    return { ok: true, value: undefined };
  } catch (error) {
    return { ok: false, error: `Mnemosyne is unreachable: ${detail(error, config)}` };
  }
}

export async function recallMnemosyne(
  config: MnemosyneConnectionConfig,
  query: string,
  bank: string,
  limit: number,
  options: CallOptions = {},
): Promise<MnemosyneResult<MnemosyneHit[]>> {
  try {
    const payload = await callTool(
      config,
      "mnemosyne_recall",
      { query, bank, limit: Math.min(Math.max(Math.trunc(limit) || 1, 1), MAX_BANK_RECALL) },
      options,
    );
    const rows = (payload as { results?: unknown } | undefined)?.results;
    if (!Array.isArray(rows)) throw new Error("the server returned no results list");
    const hits: MnemosyneHit[] = [];
    for (const row of rows) {
      const item = row as { id?: unknown; content?: unknown; score?: unknown } | null;
      const content = typeof item?.content === "string" ? item.content.trim() : "";
      if (typeof item?.id !== "string" || !item.id || !content) continue;
      hits.push({ id: item.id, content, score: typeof item.score === "number" ? item.score : 0 });
    }
    return { ok: true, value: hits };
  } catch (error) {
    return { ok: false, error: failure("recall", error, config) };
  }
}

export async function rememberMnemosyne(
  config: MnemosyneConnectionConfig,
  content: string,
  bank: string,
  options: CallOptions = {},
): Promise<MnemosyneResult<void>> {
  const text = content.trim();
  if (!text) return { ok: false, error: "content is required" };
  try {
    const payload = await callTool(
      config,
      "mnemosyne_remember",
      { content: text, bank, source: "rakazo", scope: "global" },
      options,
    );
    const status = (payload as { status?: unknown } | undefined)?.status;
    if (status !== "stored") {
      return { ok: false, error: "Mnemosyne did not store the memory (it was filtered)." };
    }
    return { ok: true, value: undefined };
  } catch (error) {
    return { ok: false, error: failure("remember", error, config) };
  }
}

/** Ids belong to one bank: asking another bank for the id finds nothing and deletes nothing. */
export async function forgetMnemosyne(
  config: MnemosyneConnectionConfig,
  id: string,
  bank: string,
  options: CallOptions = {},
): Promise<MnemosyneResult<{ deleted: boolean }>> {
  try {
    const payload = await callTool(config, "mnemosyne_forget", { memory_id: id, bank }, options);
    const status = (payload as { status?: unknown } | undefined)?.status;
    if (status !== "deleted" && status !== "not_found") {
      return {
        ok: false,
        error: failure("forget", new Error(errorText(payload, "unexpected reply")), config),
      };
    }
    return { ok: true, value: { deleted: status === "deleted" } };
  } catch (error) {
    return { ok: false, error: failure("forget", error, config) };
  }
}
