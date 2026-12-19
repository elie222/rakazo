import { createHash } from "node:crypto";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorProvider,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import { connectedContextFor, declaredRead } from "@rakazo/adapters";
import type {
  PageLiveBinding,
  PageSourceError,
  PageSourceRead,
  PageSourceReadInput,
} from "@rakazo/contracts";
import {
  PAGE_LIVE_RESULT_MAX_BYTES,
  PAGE_SOURCE_ERROR_CODES,
  pageLiveRefreshSeconds,
} from "@rakazo/contracts";
import type { ActionApprovalRule, ClientErrorKind } from "@rakazo/core";
import {
  abortableDelay,
  ClientError,
  connectorKindFromToolName,
  connectorToolApprovalIdentity,
  deadlineSignal,
  watchToolRefusal,
  withAbort,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, listApprovalRules, usableMcpServerIn } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { pageLiveBindings } from "@rakazo/page-kit/compile";
import { windowCounter } from "../http/window-counter.js";
import { readPageReview } from "./page-collaboration.js";

type Viewer = { userId: string; spaceId: string };

const READ_TIMEOUT_MS = 20_000;
/** Per viewer and page, so one open page cannot use up the reads of another. */
/** Counted per viewer and page, so one open page cannot use up another's reads. */
const READS_PER_MINUTE = 60;
const MINUTE_MS = 60_000;
const encoder = new TextEncoder();

const REFUSALS: Record<PageSourceError, { kind: ClientErrorKind; message: string }> = {
  not_connected: {
    kind: "FORBIDDEN",
    message: "Connect the app this page reads from to see live data.",
  },
  forbidden: { kind: "FORBIDDEN", message: "You can't read this source." },
  too_large: { kind: "UNPROCESSABLE_CONTENT", message: "The data is too large to show live." },
  rate_limited: { kind: "TOO_MANY_REQUESTS", message: "Refreshing too often. Try again soon." },
  failed: { kind: "SERVICE_UNAVAILABLE", message: "The live data could not be read." },
};

/** A refusal with a fixed message and a stable code; nothing the tool said travels with it. */
function refuse(error: PageSourceError): ClientError {
  const { kind, message } = REFUSALS[error];
  return new ClientError(kind, message, PAGE_SOURCE_ERROR_CODES[error]);
}

/**
 * The live declaration of one source in a page version the viewer may read, from the stored
 * source. The request names only the page, version and source; the tool and arguments are never
 * taken from it. Null when the version or source has no valid declaration. Writes nothing.
 */
export function storedPageBinding(prisma: PrismaClient) {
  return async (viewer: Viewer, input: PageSourceReadInput): Promise<PageLiveBinding | null> => {
    const stored = await readPageReview(prisma, viewer, input.pageId, async (tx, access) => {
      const version = input.version ?? access.page.currentVersion;
      if (version < (access.grant?.firstVersion ?? 1)) throw new IsolationError();
      return tx.pageVersion.findUnique({
        where: { pageId_version: { pageId: input.pageId, version } },
        select: { source: true },
      });
    });
    if (!stored) return null;
    try {
      const bindings = pageLiveBindings(stored.source);
      return Object.hasOwn(bindings, input.sourceId) ? bindings[input.sourceId]! : null;
    } catch {
      return null;
    }
  };
}

type Reader = Pick<ConnectorProvider, "discoverTools" | "execute" | "resolveCall">;

type PageSourceDeps = {
  connector: Reader;
  binding: (viewer: Viewer, input: PageSourceReadInput) => Promise<PageLiveBinding | null>;
  /** The owning bot for a viewer's own non-archived page in the same Space, if any. */
  pageBotId?: (viewer: Viewer, input: PageSourceReadInput) => Promise<string | null>;
  /** The connected apps the viewer may use in their own Space. */
  context: (viewer: Viewer) => Promise<Pick<AdapterContext, "connectedConnections">>;
  /** Whether the viewer has any usable custom MCP server in their own Space (or assigned to `botId`). */
  hasMcp?: (viewer: Viewer, botId?: string) => Promise<boolean>;
  /** The viewer's own approval rules. */
  rules: (viewer: Viewer) => Promise<ActionApprovalRule[]>;
};

/**
 * A live reading of one page source, run as the viewer: with their connected apps, their Space's
 * policy and their approval rules, never the page owner's. Readings are not stored or logged;
 * identical concurrent reads by one viewer share a single run.
 */
export function createPageSourceReader(
  deps: PageSourceDeps,
  options: { timeoutMs?: number; perMinute?: number } = {},
) {
  const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS;
  const perMinute = options.perMinute ?? READS_PER_MINUTE;
  const reads = windowCounter(MINUTE_MS);
  const running = new Map<string, Promise<PageSourceRead>>();

  async function run(
    viewer: Viewer,
    input: PageSourceReadInput,
    binding: PageLiveBinding,
  ): Promise<PageSourceRead> {
    const operationId = `page-source:${input.pageId}:${Date.now()}`;
    const signal = deadlineSignal(timeoutMs);
    const connected = await deps.context(viewer);
    const isMcp = binding.tool.startsWith("mcp__");
    const botId = isMcp ? ((await deps.pageBotId?.(viewer, input)) ?? undefined) : undefined;
    const hasConnected = Boolean(connected.connectedConnections?.length);
    if (!hasConnected && !(isMcp && (await deps.hasMcp?.(viewer, botId)))) {
      throw refuse("not_connected");
    }
    const ctx: AdapterContext = {
      operationId,
      traceId: operationId,
      spaceId: viewer.spaceId,
      userId: viewer.userId,
      ...(botId ? { botId } : {}),
      signal,
      ...connected,
    };
    const args = binding.args ?? {};
    const call: ConnectorCall = { tool: binding.tool, args, executionId: operationId };
    let resolved: { call: ConnectorCall; tool: ConnectorTool } | undefined;
    if (isMcp) {
      try {
        resolved = await withAbort(
          Promise.resolve(deps.connector.resolveCall?.(call, ctx)),
          signal,
        );
      } catch (error) {
        getLogger().warn("page source lookup failed", {
          "page.id": input.pageId,
          "source.id": input.sourceId,
          reason: error instanceof Error ? error.name : "unknown",
        });
        throw refuse("failed");
      }
    } else {
      let tools: ConnectorTool[];
      try {
        tools = await withAbort(deps.connector.discoverTools(ctx), signal);
      } catch {
        throw refuse("failed");
      }
      const tool = tools.find((candidate) => candidate.name === binding.tool);
      resolved = tool ? { call: { ...call, route: tool.route }, tool } : undefined;
      if (!resolved) {
        try {
          resolved = await withAbort(
            Promise.resolve(deps.connector.resolveCall?.(call, ctx)),
            signal,
          );
        } catch (error) {
          getLogger().warn("page source lookup failed", {
            "page.id": input.pageId,
            "source.id": input.sourceId,
            reason: error instanceof Error ? error.name : "unknown",
          });
          throw refuse("failed");
        }
      }
    }
    if (!resolved) throw refuse("not_connected");
    const approval = connectorToolApprovalIdentity(
      resolved.tool.name,
      resolved.tool.route,
      resolved.tool.previousName,
    );
    const refusal = watchToolRefusal({
      toolName: approval.name,
      toolAliases: approval.aliases,
      connectorKind: connectorKindFromToolName(
        approval.name,
        ctx.connectedConnections?.map((row) => row.externalId),
      ),
      readOnly: declaredRead(resolved.tool),
      rules: await deps.rules(viewer),
    });
    if (refusal) throw refuse("forbidden");
    const target = resolved.call;
    let data: unknown;
    let failed = false;
    try {
      await withAbort(
        (async () => {
          for await (const event of deps.connector.execute(target, ctx)) {
            if (event.type === "result") data = event.data;
            else if (event.type === "error") failed = true;
          }
        })(),
        signal,
      );
    } catch (error) {
      getLogger().warn("page source read failed", {
        "page.id": input.pageId,
        "source.id": input.sourceId,
        reason: error instanceof Error ? error.name : "unknown",
      });
      throw refuse("failed");
    }
    if (data && typeof data === "object") {
      const result = data as { isError?: boolean; error?: unknown };
      if (result.isError === true || result.error != null) failed = true;
    }
    if (failed) throw refuse("failed");
    const value = data ?? null;
    if (encoder.encode(JSON.stringify(value)).length > PAGE_LIVE_RESULT_MAX_BYTES) {
      throw refuse("too_large");
    }
    return { value: value as PageSourceRead["value"], asOf: new Date().toISOString() };
  }

  return async function read(
    viewer: Viewer,
    requested: PageSourceReadInput,
  ): Promise<PageSourceRead> {
    const input: PageSourceReadInput = {
      pageId: requested.pageId,
      sourceId: requested.sourceId,
      ...(requested.version === undefined ? {} : { version: requested.version }),
    };
    if (reads(`${viewer.spaceId}:${viewer.userId}:${input.pageId}`) > perMinute)
      throw refuse("rate_limited");
    const binding = await declaredSource(deps.binding, viewer, input);
    if (!binding) throw refuse("forbidden");
    const key = JSON.stringify([
      viewer.userId,
      viewer.spaceId,
      input.pageId,
      input.version ?? null,
      input.sourceId,
      createHash("sha256")
        .update(JSON.stringify([binding.tool, binding.args ?? {}]))
        .digest("hex"),
    ]);
    const joined = running.get(key);
    if (joined) return joined;
    const started = run(viewer, input, binding).finally(() => running.delete(key));
    running.set(key, started);
    return started;
  };
}

const readers = new WeakMap<object, ReturnType<typeof createPageSourceReader>>();

/**
 * The one reader of a server's live page sources, so the web and the installed apps share its
 * limits. It reads with each viewer's own connected apps and approval rules.
 */
export function pageSourceReader(deps: { prisma: PrismaClient; connectors: Reader }) {
  let reader = readers.get(deps.prisma);
  if (!reader) {
    reader = createPageSourceReader({
      connector: deps.connectors,
      binding: storedPageBinding(deps.prisma),
      pageBotId: async (viewer, input) => {
        try {
          return await readPageReview(
            deps.prisma,
            viewer,
            input.pageId,
            async (_tx, access) =>
              access.owner &&
              access.page.bot &&
              access.page.bot.spaceId === viewer.spaceId &&
              !access.page.bot.archivedAt
                ? access.page.bot.id
                : null,
            true,
          );
        } catch (error) {
          if (error instanceof IsolationError) return null;
          throw error;
        }
      },
      context: (viewer) => connectedContextFor(deps.prisma, viewer),
      hasMcp: async (viewer, botId) => {
        const usable = await usableMcpServerIn(deps.prisma, viewer);
        const count = await deps.prisma.mcpServer.count({
          where: {
            AND: [
              usable,
              {
                OR: [
                  { allBots: true },
                  ...(botId
                    ? [
                        {
                          assignments: {
                            some: { botId, spaceId: viewer.spaceId, userId: viewer.userId },
                          },
                        },
                      ]
                    : []),
                ],
              },
            ],
          },
        });
        return count > 0;
      },
      rules: async (viewer) =>
        (await listApprovalRules(deps.prisma, viewer)) as ActionApprovalRule[],
    });
    readers.set(deps.prisma, reader);
  }
  return reader;
}

/**
 * The signals of one viewer's open live source: a content-free tick every declared interval
 * (clamped to 15 seconds .. 24 hours), only for as long as the stream is open and the viewer may
 * still read the page. Each stream belongs to the viewer who opened it, and nothing about the
 * source's value or the viewer travels with a tick. The first read is the host's own; the first
 * tick comes one interval after the stream opens. A source that is not live, or that the viewer
 * cannot read, refuses the stream.
 */
export async function* followPageSource(
  binding: PageSourceDeps["binding"],
  viewer: Viewer,
  requested: PageSourceReadInput,
  signal: AbortSignal,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = abortableDelay,
): AsyncGenerator<{ type: "tick"; everySeconds: number }> {
  const input = followedInput(requested);
  const everySeconds = await pageSourceTickSeconds(binding, viewer, input);
  while (!signal.aborted) {
    await wait(everySeconds * 1000, signal);
    if (signal.aborted) return;
    // Access can end while the page is open; the stream ends with it.
    if (!(await declaredSource(binding, viewer, input))) throw refuse("forbidden");
    yield { type: "tick", everySeconds };
  }
}

function followedInput(requested: PageSourceReadInput): PageSourceReadInput {
  return {
    pageId: requested.pageId,
    sourceId: requested.sourceId,
    ...(requested.version === undefined ? {} : { version: requested.version }),
  };
}

async function declaredSource(
  binding: PageSourceDeps["binding"],
  viewer: Viewer,
  input: PageSourceReadInput,
) {
  try {
    return await binding(viewer, input);
  } catch (error) {
    // Only a viewer without access is refused; a failed lookup surfaces so the client retries it.
    if (error instanceof IsolationError) return null;
    throw error;
  }
}

/**
 * How often a live source ticks for this viewer, in seconds. A source that is not live, or that
 * the viewer cannot read, is refused, so a stream can be refused before it opens.
 */
export async function pageSourceTickSeconds(
  binding: PageSourceDeps["binding"],
  viewer: Viewer,
  requested: PageSourceReadInput,
): Promise<number> {
  const first = await declaredSource(binding, viewer, followedInput(requested));
  const everySeconds = pageLiveRefreshSeconds(first?.refreshSeconds);
  if (everySeconds === undefined) throw refuse("forbidden");
  return everySeconds;
}
