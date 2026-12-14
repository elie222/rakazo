import type { AgentRunModel } from "@autobots/adapter-kit";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@autobots/contracts";
import { deadlineSignal, isUnreachableModelServerError, normalizeRunError } from "@autobots/core";
import { bestEffort } from "@autobots/logging";
import { localBaseUrl, localModelFetch } from "./pi-local-provider.js";
import { LOCAL_PROVIDER_ID } from "./pi-local-provider-id.js";
import { createOpenAiCompatibleFetch } from "./pi-openai-compatible-provider.js";

/** The wait a person would give a server on their own network before calling it unreachable. */
const MODEL_SERVER_CHECK_TIMEOUT_MS = 8_000;

/**
 * The run error is classified again on every render, so the line names no host (a hostname can
 * read as a quota or billing word) and no status word next to a code (it would read as the run's
 * own status). The error above it already names the address.
 */
const CHECKED = "Checked again from inside Autobots:";

type CheckedModel = Pick<AgentRunModel, "provider" | "baseUrl" | "allowPrivateEndpoint">;

/**
 * When a run could not reach the user's own model server, ask the server once more over the
 * same route and add what happened to the error. The user's own machine can often reach the
 * server while Autobots cannot, so only a check from inside Autobots tells them where to look.
 */
export async function withModelServerCheck(
  error: string,
  model: CheckedModel,
  signal: AbortSignal,
): Promise<string> {
  // A bare "Connection error." gets no line: clients from before this check read it as
  // unreachable only while it stands alone.
  if (!isUnreachableModelServerError(error)) return error;
  // Only a bare transport error: a status or a JSON body means the server, or a gateway in front
  // of it, answered, and a line after a JSON body would stop that body from being read.
  const { status, providerMessage } = normalizeRunError(error);
  if (status !== undefined || providerMessage !== error.trim()) return error;
  const route = modelServerRoute(model);
  if (!route) return error;
  const outcome = await checkModelServer(route, signal);
  return outcome ? `${error}\n${outcome}` : error;
}

function modelServerRoute(
  model: CheckedModel,
): { baseUrl: string; fetch: typeof globalThis.fetch } | undefined {
  if (model.provider === LOCAL_PROVIDER_ID) {
    return { baseUrl: localBaseUrl(), fetch: localModelFetch() };
  }
  if (model.provider === OPENAI_COMPATIBLE_PROVIDER_ID && model.baseUrl) {
    return {
      baseUrl: model.baseUrl,
      fetch: createOpenAiCompatibleFetch(undefined, undefined, {
        allowPrivate: model.allowPrivateEndpoint,
      }),
    };
  }
  return undefined;
}

async function checkModelServer(
  route: { baseUrl: string; fetch: typeof globalThis.fetch },
  signal: AbortSignal,
): Promise<string | undefined> {
  // Every compatible server answers its model list, without a key or a loaded model.
  let end = route.baseUrl.length;
  while (end > 0 && route.baseUrl[end - 1] === "/") {
    end--;
  }
  const url = new URL(`${route.baseUrl.slice(0, end)}/models`);
  const deadline = deadlineSignal(MODEL_SERVER_CHECK_TIMEOUT_MS, signal);
  try {
    // A redirect is an answer from this server; following it would check another one.
    const response = await route.fetch(url, { redirect: "manual", signal: deadline });
    await bestEffort("cancel unread model server check body", response.body?.cancel());
    return `${CHECKED} the server answered with response code ${response.status}.`;
  } catch (error) {
    // A cancelled run reports the cancel, not the server.
    if (signal.aborted) return undefined;
    if (deadline.aborted) {
      return `${CHECKED} no answer within ${MODEL_SERVER_CHECK_TIMEOUT_MS / 1000} seconds.`;
    }
    const cause = deepestCause(error);
    // The compatible route refuses every redirect, but sending one still means the server answered.
    if (cause instanceof Error && cause.message === "unexpected redirect") {
      return `${CHECKED} the server answered with a redirect.`;
    }
    return `${CHECKED} the request failed (${transportReason(cause)}).`;
  }
}

/** undici keeps the reason in the deepest `cause`: `fetch failed` wraps `connect ECONNREFUSED`. */
function deepestCause(error: unknown): unknown {
  let deepest = error;
  for (let depth = 0; depth < 5 && deepest instanceof Error && deepest.cause; depth++) {
    deepest = deepest.cause;
  }
  return deepest;
}

function transportReason(cause: unknown): string {
  const code = (cause as { code?: unknown } | undefined)?.code;
  if (typeof code === "string" && code) return code;
  return cause instanceof Error ? cause.message : String(cause);
}
