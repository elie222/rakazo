import type { ServerUpdateCheck, ServerUpdateRun, ServerUpdateStatus } from "@rakazo/contracts";
import { ServerUpdateRunSchema } from "@rakazo/contracts";
import {
  ClientError,
  deadlineSignal,
  OFFICIAL_REPO_URL,
  readBoundedJsonResponse,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";

const STATUS_TIMEOUT_MS = 5_000;
const PLAN_TIMEOUT_MS = 30_000;
const APPLY_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const OFFICIAL_MAIN_REQUEST = {
  repoUrl: OFFICIAL_REPO_URL,
  branch: "main",
  channel: "main",
} as const;

interface UpdaterClientOptions {
  updaterUrl: string | undefined;
  updaterToken: string | undefined;
  revision: string | undefined;
  fetch?: typeof globalThis.fetch;
}

interface UpdaterClient {
  status(): Promise<ServerUpdateStatus>;
  check(): Promise<ServerUpdateCheck>;
  apply(): Promise<{ started: true }>;
}

interface SidecarStateResponse {
  running?: unknown;
  currentTag?: unknown;
  previousTag?: unknown;
  lastRun?: unknown;
  capabilities?: {
    mainChannel?: unknown;
    asyncApply?: unknown;
  };
}

function supportsUiUpdates(state: SidecarStateResponse): boolean {
  return state.capabilities?.mainChannel === true && state.capabilities?.asyncApply === true;
}

interface SidecarPlanResponse {
  upToDate?: unknown;
  currentTag?: unknown;
  targetTag?: unknown;
  targetCommit?: unknown;
  reason?: unknown;
}

interface SidecarErrorResponse {
  error?: unknown;
}

export function createUpdaterClient(options: UpdaterClientOptions): UpdaterClient {
  const baseUrl = options.updaterUrl?.replace(/\/+$/, "");
  const token = options.updaterToken;
  const revision = options.revision ?? null;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const unavailableStatus = (): ServerUpdateStatus => ({
    available: false,
    running: false,
    currentTag: null,
    previousTag: null,
    revision,
    lastRun: null,
  });

  const requireConfigured = () => {
    if (!baseUrl || !token) {
      throw new ClientError("BAD_REQUEST", "Server updates are not enabled.");
    }
    return { baseUrl, token };
  };

  async function requestJson<T>(
    path: string,
    init: { method: "GET" | "POST"; body?: unknown; timeoutMs: number },
  ): Promise<T> {
    const config = requireConfigured();
    const signal = deadlineSignal(init.timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(`${config.baseUrl}${path}`, {
        method: init.method,
        headers: {
          authorization: `Bearer ${config.token}`,
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal,
      });
    } catch (error) {
      throw new ClientError(
        "SERVICE_UNAVAILABLE",
        "Could not reach the updater sidecar.",
        undefined,
        {
          cause: error,
        },
      );
    }
    if (!response.ok) {
      let detail: string | undefined;
      try {
        const parsed = await readBoundedJsonResponse<SidecarErrorResponse>(
          response,
          MAX_RESPONSE_BYTES,
          signal,
        );
        if (typeof parsed.error === "string" && parsed.error.trim() !== "") {
          detail = parsed.error.trim();
        }
      } catch {
        // Ignore malformed error bodies from the sidecar; fall back to a plain status message.
      }
      if (response.status >= 400 && response.status < 500) {
        throw new ClientError("BAD_REQUEST", detail ?? "The updater refused the request.");
      }
      throw new ClientError(
        "SERVICE_UNAVAILABLE",
        detail ?? "The updater sidecar returned an error.",
      );
    }
    try {
      return await readBoundedJsonResponse<T>(response, MAX_RESPONSE_BYTES, signal);
    } catch (error) {
      throw new ClientError(
        "SERVICE_UNAVAILABLE",
        "The updater sidecar returned an unreadable response.",
        undefined,
        { cause: error },
      );
    }
  }

  const ensureSupported = async () => {
    const state = await requestJson<SidecarStateResponse>("/state", {
      method: "GET",
      timeoutMs: STATUS_TIMEOUT_MS,
    });
    if (!supportsUiUpdates(state)) {
      throw new ClientError(
        "BAD_REQUEST",
        "Update the updater sidecar before using UI-triggered updates.",
      );
    }
  };

  return {
    async status(): Promise<ServerUpdateStatus> {
      if (!baseUrl || !token) return unavailableStatus();
      let refusal: unknown;
      const data = await bestEffort(
        "read updater sidecar state",
        requestJson<SidecarStateResponse>("/state", {
          method: "GET",
          timeoutMs: STATUS_TIMEOUT_MS,
        }).catch((error: unknown) => {
          // A refusal (say, an unreadable deployment .env) is the admin's to fix, so /admin shows
          // it. An unreachable sidecar is usually mid-recreate, so the section hides instead.
          if (error instanceof ClientError && error.kind === "BAD_REQUEST") refusal = error;
          throw error;
        }),
      );
      if (refusal) throw refusal;
      if (!data || !supportsUiUpdates(data)) return unavailableStatus();
      const parsedLastRun = ServerUpdateRunSchema.nullable().safeParse(data.lastRun ?? null);
      const lastRun: ServerUpdateRun | null = parsedLastRun.success ? parsedLastRun.data : null;
      return {
        available: true,
        running: data.running === true,
        currentTag: typeof data.currentTag === "string" ? data.currentTag : null,
        previousTag: typeof data.previousTag === "string" ? data.previousTag : null,
        revision,
        lastRun,
      };
    },

    async check(): Promise<ServerUpdateCheck> {
      await ensureSupported();
      const data = await requestJson<SidecarPlanResponse>("/plan", {
        method: "POST",
        body: OFFICIAL_MAIN_REQUEST,
        timeoutMs: PLAN_TIMEOUT_MS,
      });
      return {
        upToDate: data.upToDate === true,
        currentTag: typeof data.currentTag === "string" ? data.currentTag : null,
        targetTag: typeof data.targetTag === "string" ? data.targetTag : null,
        targetCommit: typeof data.targetCommit === "string" ? data.targetCommit : null,
        reason: typeof data.reason === "string" ? data.reason : "",
      };
    },

    async apply(): Promise<{ started: true }> {
      await ensureSupported();
      await requestJson<{ started?: boolean }>("/apply?async=1", {
        method: "POST",
        body: OFFICIAL_MAIN_REQUEST,
        timeoutMs: APPLY_TIMEOUT_MS,
      });
      return { started: true };
    },
  };
}
