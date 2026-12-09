import { AsyncLocalStorage } from "node:async_hooks";
import type { SpanAttributes, TelemetryContext, TelemetrySpan } from "@earendil-works/pi-telemetry";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { redactSecrets } from "@rakazo/core";

const current = new AsyncLocalStorage<TelemetryContext>();
let exporter: Promise<{ context: TelemetryContext; shutdown(): Promise<void> }> | undefined;

/** Disabled deployments never load or initialize the OTel SDK. */
export async function withPiTelemetry<T>(
  request: Pick<AgentRunRequest, "botId" | "runId" | "routineId">,
  work: (span?: TelemetrySpan) => Promise<T>,
): Promise<T> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return work();
  exporter ??= import("./pi-telemetry-otel.js").then(({ createPiTelemetryExporter }) =>
    createPiTelemetryExporter(),
  );
  let telemetry: TelemetryContext;
  try {
    telemetry = (await exporter).context;
  } catch {
    // Invalid optional observability configuration must not fail a run or log headers.
    return work();
  }
  return telemetry.startSpan(
    {
      name: "rakazo.agent.run",
      attributes: {
        "rakazo.bot.id": request.botId,
        "rakazo.run.id": request.runId,
        "rakazo.routine.id": request.routineId ?? undefined,
      },
    },
    (span) => current.run(span, () => work(span)),
  );
}

export function withPiTelemetrySpan<T>(
  name: string,
  attributes: SpanAttributes,
  work: (span?: TelemetrySpan) => Promise<T>,
): Promise<T> {
  const parent = current.getStore();
  if (!parent) return work();
  return parent.startSpan({ name, attributes }, (span) => current.run(span, () => work(span)));
}

export async function shutdownPiTelemetry(): Promise<void> {
  if (!exporter) return;
  try {
    await (await exporter).shutdown();
  } catch {
    /* Export failures are best effort. */
  }
  exporter = undefined;
}

/**
 * Content serialization is optional and must never interrupt model/tool execution. The run's
 * secret values are redacted from string values and property names before anything is serialized:
 * matching the serialized text would miss a secret that JSON escapes (a quote, a backslash, a
 * control character), and a match that starts inside an escape sequence could leave the attribute
 * unparseable.
 */
export function recordPiTelemetryContent(
  span: TelemetrySpan | undefined,
  key: string,
  value: unknown,
  secrets: readonly string[] = [],
): void {
  if (!span || process.env.OTEL_CAPTURE_CONTENT !== "true") return;
  try {
    const text = JSON.stringify(secrets.length === 0 ? value : redactContent(value, secrets));
    if (text === undefined) return;
    span.setAttributes({ [key]: text });
  } catch {
    /* Non-serializable content is omitted. */
  }
}

/**
 * The same content with every secret removed from its strings and property names. Plain objects and
 * arrays are copied; anything else keeps its own serialization, so a Date or a class instance is
 * written as it would have been without this pass.
 */
function redactContent(
  value: unknown,
  secrets: readonly string[],
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (value === null || typeof value !== "object") return value;
  // A cycle is left for JSON.stringify to report, as it would without this copy.
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactContent(item, secrets, seen));
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const redacted: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    redacted[redactSecrets(name, secrets)] = redactContent(item, secrets, seen);
  }
  return redacted;
}
