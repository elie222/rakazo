import { cancelResponseBody } from "@rakazo/core";
import { getLogger, monitoringUserId } from "@rakazo/logging";
import { markExpectedFailure } from "@rakazo/logging/hono";
import type { MonitoringConfig } from "@rakazo/logging/monitoring";
import { scrubMonitoringText } from "@rakazo/logging/monitoring";
import { Hono } from "hono";
import type { AppEnv } from "../env.js";
import { requestBodyLimit } from "../http/request-body-limit.js";
import {
  object,
  rebuildEnvelope,
  sanitizeNativeEnvelope,
  sanitizeNativeEvent,
} from "./native-monitoring.js";

/**
 * Browser error reporting. The web image is shared by every deployment, so the browser learns its
 * DSN from the API at runtime instead of at build time. Reports go back through the API tunnel:
 * same origin, so ad blockers and the collector's CORS policy do not drop them.
 */
const MONITORING_TUNNEL_PATH = "/api/monitoring/tunnel";
export const MAX_MONITORING_ENVELOPE_BYTES = 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 10_000;
const FORWARDED_RESPONSE_HEADERS = ["retry-after", "x-sentry-rate-limits"];

type MonitoringConfigResponse = MonitoringConfig;

interface DsnTarget {
  publicKey: string;
  envelopeUrl: string;
}

export function parseDsn(dsn: string): DsnTarget | undefined {
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  const segments = url.pathname.split("/").filter(Boolean);
  const projectId = segments.pop();
  if (!url.username || !projectId || !/^[\w-]+$/.test(projectId)) return undefined;
  const prefix = segments.length > 0 ? `/${segments.join("/")}` : "";
  return {
    publicKey: url.username,
    envelopeUrl: `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/`,
  };
}

export function monitoringRoutes(
  config: AppEnv["browserMonitoring"],
  fetchImpl: typeof fetch = fetch,
  sessionUserId: (request: Request) => Promise<string | undefined> = async () => undefined,
) {
  const app = new Hono();
  const target = config ? parseDsn(config.dsn) : undefined;
  if (config && !target) {
    getLogger().warn("Browser error reporting is disabled; SENTRY_BROWSER_DSN is not a valid DSN.");
  }

  app.get("/api/monitoring/config", async (c) => {
    c.header("cache-control", "no-store");
    if (!config || !target) return c.json({ dsn: null } satisfies MonitoringConfigResponse);
    const secret = config.pseudonymSecret;
    const userId = secret ? await sessionUserId(c.req.raw).catch(() => undefined) : undefined;
    return c.json({
      dsn: config.dsn,
      environment: config.environment ?? null,
      release: config.release ?? null,
      tunnel: MONITORING_TUNNEL_PATH,
      userId: secret && userId ? monitoringUserId(secret, userId) : null,
    } satisfies MonitoringConfigResponse);
  });

  app.post(MONITORING_TUNNEL_PATH, requestBodyLimit(MAX_MONITORING_ENVELOPE_BYTES), async (c) => {
    if (!target || !config) return c.notFound();
    const envelope = new Uint8Array(await c.req.arrayBuffer());
    // Only envelopes addressed to the configured project are forwarded, so the tunnel is not an
    // open relay to arbitrary collectors.
    if (!addressedTo(envelope, target)) return c.json({ error: "Unknown DSN." }, 403);
    let filtered: Uint8Array | undefined;
    try {
      filtered = sanitizeWebEnvelope(envelope, config);
    } catch {
      return c.body(null, 400);
    }
    // The SDK also posts its own drop counts; accept them so the browser logs no failed request.
    if (!filtered) return c.body(null, 200);
    return forwardEnvelope(target, filtered, fetchImpl);
  });

  app.post(
    "/api/monitoring/native/:surface/api/0/envelope/",
    requestBodyLimit(MAX_MONITORING_ENVELOPE_BYTES),
    async (c) => {
      const surface = c.req.param("surface");
      if (!target || !config || (surface !== "mobile" && surface !== "desktop"))
        return c.notFound();
      let envelope: Uint8Array;
      try {
        envelope = await sanitizeNativeEnvelope(
          new Uint8Array(await c.req.arrayBuffer()),
          c.req.header("content-encoding"),
          surface,
          config,
        );
      } catch {
        return c.body(null, 400);
      }
      return forwardEnvelope(target, envelope, fetchImpl);
    },
  );

  return app;
}

const METRIC_ATTRIBUTES = [
  "sentry.environment",
  "sentry.release",
  "sentry.sdk.name",
  "sentry.sdk.version",
  "sentry.timestamp.sequence",
];

/** Reply times: a named duration with no attributes beyond the ones the SDK adds to every metric. */
function safeMetrics(value: unknown): Record<string, unknown>[] {
  const metric = object(value);
  const { timestamp, trace_id, name, value: ms } = metric;
  if (
    typeof timestamp !== "number" ||
    typeof ms !== "number" ||
    typeof name !== "string" ||
    !/^[a-z][a-z._]{0,99}$/.test(name) ||
    typeof trace_id !== "string" ||
    !/^[0-9a-f]{32}$/.test(trace_id)
  )
    return [];
  const input = object(metric.attributes);
  const attributes: Record<string, unknown> = {};
  for (const key of METRIC_ATTRIBUTES) {
    const { value } = object(input[key]);
    if (typeof value === "string")
      attributes[key] = { value: scrubMonitoringText(value), type: "string" };
    else if (Number.isSafeInteger(value)) attributes[key] = { value, type: "integer" };
  }
  return [
    {
      timestamp,
      trace_id,
      name,
      type: "distribution",
      unit: "millisecond",
      value: ms,
      attributes,
    },
  ];
}

/** The browser filters its own reports, but only the server can hold every client to that. */
function sanitizeWebEnvelope(
  data: Uint8Array,
  target: Pick<MonitoringConfig, "dsn" | "environment">,
): Uint8Array | undefined {
  return rebuildEnvelope(
    data,
    ({ event_id, sent_at }) => ({
      ...(typeof event_id === "string" && { event_id: scrubMonitoringText(event_id) }),
      // The collector corrects a wrong browser clock with it.
      ...(typeof sent_at === "string" && { sent_at: scrubMonitoringText(sent_at) }),
      dsn: target.dsn,
    }),
    {
      event: (payload) => {
        const event = sanitizeNativeEvent(payload, "web");
        if (!event.message && !event.exception) throw new Error("Empty event");
        if (target.environment) event.environment = target.environment;
        return { header: {}, payload: event };
      },
      trace_metric: (payload) => {
        const { version, items } = object(payload);
        const metrics = Array.isArray(items) ? items.slice(0, 1000).flatMap(safeMetrics) : [];
        if (!metrics.length) return undefined;
        return {
          header: {
            item_count: metrics.length,
            content_type: "application/vnd.sentry.items.trace-metric+json",
          },
          payload: {
            ...(typeof version === "number" && { version }),
            ingest_settings: { infer_ip: "never", infer_user_agent: "never" },
            items: metrics,
          },
        };
      },
    },
  );
}

async function forwardEnvelope(
  target: DsnTarget,
  envelope: Uint8Array,
  fetchImpl: typeof fetch,
): Promise<Response> {
  try {
    const upstream = await fetchImpl(`${target.envelopeUrl}?sentry_key=${target.publicKey}`, {
      method: "POST",
      headers: { "content-type": "application/x-sentry-envelope" },
      body: new Uint8Array(envelope),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    cancelResponseBody(upstream);
    const headers = new Headers();
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    if (!upstream.ok) {
      getLogger().warn("client error report forwarding rejected", {
        "http.status": upstream.status,
      });
      markExpectedFailure();
    }
    return new Response(null, { status: upstream.status, headers });
  } catch {
    getLogger().warn("client error report forwarding failed");
    markExpectedFailure();
    return new Response(null, { status: 502 });
  }
}

function addressedTo(envelope: Uint8Array, target: DsnTarget): boolean {
  const newline = envelope.indexOf(10);
  let header: unknown;
  try {
    header = JSON.parse(
      new TextDecoder().decode(newline === -1 ? envelope : envelope.subarray(0, newline)),
    );
  } catch {
    return false;
  }
  const dsn = (header as { dsn?: unknown } | null)?.dsn;
  const parsed = typeof dsn === "string" ? parseDsn(dsn) : undefined;
  return parsed?.envelopeUrl === target.envelopeUrl && parsed.publicKey === target.publicKey;
}
