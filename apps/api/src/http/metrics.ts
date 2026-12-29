import { Hono } from "hono";
import type { Pool } from "pg";
import { isInternalRequest } from "./health.js";

export type PrometheusMetricType = "gauge" | "counter";

export interface PrometheusSample {
  labels?: Record<string, string>;
  value: number;
}

export interface PrometheusMetric {
  name: string;
  help: string;
  type: PrometheusMetricType;
  samples: PrometheusSample[];
}

export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** Formats metrics in Prometheus text exposition format 0.0.4 without external dependencies. */
export function formatPrometheusMetrics(metrics: readonly PrometheusMetric[]): string {
  const lines: string[] = [];
  for (const metric of metrics) {
    const valid = metric.samples.filter((sample) => Number.isFinite(sample.value));
    if (valid.length === 0) continue;
    lines.push(`# HELP ${metric.name} ${escapeHelp(metric.help)}`);
    lines.push(`# TYPE ${metric.name} ${metric.type}`);
    for (const sample of valid) {
      const labelText = formatLabels(sample.labels);
      lines.push(`${metric.name}${labelText} ${sample.value}`);
    }
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function escapeHelp(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function formatLabels(labels?: Record<string, string>): string {
  if (!labels) return "";
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "";
  return `{${entries.map(([key, value]) => `${key}="${escapeLabelValue(value)}"`).join(",")}}`;
}

export interface JobQueueSnapshot {
  dueUnclaimed: number;
  oldestDueSeconds: number | null;
  lockedOverAnHour: number;
  failedPermanentlyLastDay: number;
}

type QueryablePool = Pick<Pool, "query">;
type PoolStats = Pick<Pool, "totalCount" | "idleCount" | "waitingCount"> & QueryablePool;

/** Graphile deletes finished jobs, so only waiting, locked and permanently failed ones show. */
export async function queryJobQueueSnapshot(pool: QueryablePool): Promise<JobQueueSnapshot> {
  const { rows } = await pool.query<{
    due: string;
    oldest: number | null;
    locked: string;
    failed: string;
  }>(`
    SELECT
      count(*) FILTER (WHERE is_available AND run_at <= now()) AS due,
      extract(epoch FROM now() - min(run_at) FILTER (WHERE is_available AND run_at <= now()))::float8 AS oldest,
      count(*) FILTER (WHERE locked_at < now() - interval '1 hour') AS locked,
      count(*) FILTER (
        WHERE attempts >= max_attempts AND updated_at > now() - interval '24 hours'
      ) AS failed
    FROM graphile_worker._private_jobs`);
  const row = rows[0];
  return {
    dueUnclaimed: Number(row?.due ?? 0),
    oldestDueSeconds: row?.oldest ?? null,
    lockedOverAnHour: Number(row?.locked ?? 0),
    failedPermanentlyLastDay: Number(row?.failed ?? 0),
  };
}

export interface MetricsRoutesOptions {
  pool?: PoolStats;
  jobPool?: QueryablePool;
  memoryUsage?: () => NodeJS.MemoryUsage;
  uptime?: () => number;
}

/**
 * Exposes Prometheus metrics at `GET /internal/metrics` for scrapers on the deployment's own
 * network. Public or proxy-forwarded requests receive 404, matching `/internal/health`.
 */
export function metricsRoutes(options: MetricsRoutesOptions = {}) {
  const app = new Hono();
  const readMemory = options.memoryUsage ?? process.memoryUsage;
  const readUptime = options.uptime ?? process.uptime;

  app.get("/internal/metrics", async (c) => {
    if (!isInternalRequest(c)) return c.notFound();

    const memory = readMemory();
    const metrics: PrometheusMetric[] = [
      {
        name: "rakazo_up",
        help: "1 when the API process is serving metrics.",
        type: "gauge",
        samples: [{ value: 1 }],
      },
      {
        name: "rakazo_process_uptime_seconds",
        help: "API process uptime in seconds.",
        type: "gauge",
        samples: [{ value: readUptime() }],
      },
      {
        name: "rakazo_process_memory_rss_bytes",
        help: "API process resident set size in bytes.",
        type: "gauge",
        samples: [{ value: memory.rss }],
      },
      {
        name: "rakazo_process_memory_heap_used_bytes",
        help: "API process V8 heap used in bytes.",
        type: "gauge",
        samples: [{ value: memory.heapUsed }],
      },
      {
        name: "rakazo_process_memory_heap_total_bytes",
        help: "API process V8 heap total in bytes.",
        type: "gauge",
        samples: [{ value: memory.heapTotal }],
      },
    ];

    if (options.pool) {
      metrics.push(
        {
          name: "rakazo_db_pool_total",
          help: "Total clients currently held by the primary PostgreSQL pool.",
          type: "gauge",
          samples: [{ value: options.pool.totalCount }],
        },
        {
          name: "rakazo_db_pool_idle",
          help: "Idle clients currently available in the primary PostgreSQL pool.",
          type: "gauge",
          samples: [{ value: options.pool.idleCount }],
        },
        {
          name: "rakazo_db_pool_waiting",
          help: "Callers currently waiting for a client from the primary PostgreSQL pool.",
          type: "gauge",
          samples: [{ value: options.pool.waitingCount }],
        },
      );
    }

    const jobPool = options.jobPool ?? options.pool;
    if (jobPool) {
      try {
        const snapshot = await queryJobQueueSnapshot(jobPool);
        metrics.push(
          {
            name: "rakazo_jobs_scrape_ok",
            help: "1 when Graphile Worker queue metrics were read successfully.",
            type: "gauge",
            samples: [{ value: 1 }],
          },
          {
            name: "rakazo_jobs_due_unclaimed",
            help: "Available Graphile Worker jobs whose run_at is in the past.",
            type: "gauge",
            samples: [{ value: snapshot.dueUnclaimed }],
          },
          {
            name: "rakazo_jobs_oldest_due_seconds",
            help: "Age in seconds of the oldest due unclaimed Graphile Worker job.",
            type: "gauge",
            samples: [{ value: snapshot.oldestDueSeconds ?? 0 }],
          },
          {
            name: "rakazo_jobs_locked_over_hour",
            help: "Graphile Worker jobs locked for more than one hour.",
            type: "gauge",
            samples: [{ value: snapshot.lockedOverAnHour }],
          },
          {
            name: "rakazo_jobs_failed_permanently_24h",
            help: "Graphile Worker jobs that exhausted retries in the last 24 hours.",
            type: "gauge",
            samples: [{ value: snapshot.failedPermanentlyLastDay }],
          },
        );
      } catch {
        metrics.push({
          name: "rakazo_jobs_scrape_ok",
          help: "1 when Graphile Worker queue metrics were read successfully.",
          type: "gauge",
          samples: [{ value: 0 }],
        });
      }
    }

    return c.body(formatPrometheusMetrics(metrics), 200, {
      "content-type": PROMETHEUS_CONTENT_TYPE,
    });
  });

  return app;
}
