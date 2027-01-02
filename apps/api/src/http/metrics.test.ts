import { describe, expect, it, vi } from "vitest";
import { formatPrometheusMetrics, metricsRoutes, PROMETHEUS_CONTENT_TYPE } from "./metrics.js";

describe("formatPrometheusMetrics", () => {
  it("formats counters and gauges with escaped help and sorted labels", () => {
    const body = formatPrometheusMetrics([
      {
        name: "rakazo_example_total",
        help: "Line 1\\nLine 2",
        type: "counter",
        samples: [
          {
            labels: { z: 'a"b', a: "line\nbreak" },
            value: 4,
          },
        ],
      },
      {
        name: "rakazo_ignored",
        help: "No finite samples",
        type: "gauge",
        samples: [{ value: Number.NaN }],
      },
    ]);

    expect(body).toBe(
      [
        "# HELP rakazo_example_total Line 1\\\\nLine 2",
        "# TYPE rakazo_example_total counter",
        'rakazo_example_total{a="line\\nbreak",z="a\\"b"} 4',
        "",
      ].join("\n"),
    );
  });
});

describe("GET /internal/metrics", () => {
  const fixedMemory = () => ({
    rss: 100,
    heapTotal: 80,
    heapUsed: 40,
    external: 10,
    arrayBuffers: 0,
  });

  it("refuses proxy-forwarded requests with 404", async () => {
    const app = metricsRoutes({ memoryUsage: fixedMemory, uptime: () => 12 });
    const res1 = await app.request("/internal/metrics", {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    const res2 = await app.request("/internal/metrics", {
      headers: { forwarded: "for=203.0.113.10" },
    });
    expect(res1.status).toBe(404);
    expect(res2.status).toBe(404);
  });

  it("exposes process, pool, and Graphile Worker queue gauges in Prometheus format", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [{ due: "3", oldest: 42.5, locked: "1", failed: "2" }],
    });
    const app = metricsRoutes({
      pool: { totalCount: 6, idleCount: 4, waitingCount: 1, query },
      memoryUsage: fixedMemory,
      uptime: () => 99,
    });

    const response = await app.request("/internal/metrics");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(PROMETHEUS_CONTENT_TYPE);

    const text = await response.text();
    expect(text).toContain("rakazo_up 1");
    expect(text).toContain("rakazo_process_uptime_seconds 99");
    expect(text).toContain("rakazo_process_memory_rss_bytes 100");
    expect(text).toContain("rakazo_db_pool_total 6");
    expect(text).toContain("rakazo_db_pool_idle 4");
    expect(text).toContain("rakazo_db_pool_waiting 1");
    expect(text).toContain("rakazo_jobs_scrape_ok 1");
    expect(text).toContain("rakazo_jobs_due_unclaimed 3");
    expect(text).toContain("rakazo_jobs_oldest_due_seconds 42.5");
    expect(text).toContain("rakazo_jobs_locked_over_hour 1");
    expect(text).toContain("rakazo_jobs_failed_permanently_24h 2");
  });

  it("still returns process and pool metrics when the job queue query fails", async () => {
    const query = vi.fn().mockRejectedValue(new Error("permission denied"));
    const app = metricsRoutes({
      pool: { totalCount: 2, idleCount: 2, waitingCount: 0, query },
      memoryUsage: fixedMemory,
      uptime: () => 5,
    });

    const response = await app.request("/internal/metrics");
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("rakazo_up 1");
    expect(text).toContain("rakazo_db_pool_total 2");
    expect(text).toContain("rakazo_jobs_scrape_ok 0");
    expect(text).not.toContain("rakazo_jobs_due_unclaimed");
  });
});
