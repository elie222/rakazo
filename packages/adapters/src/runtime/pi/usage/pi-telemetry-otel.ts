import { getLogContext, getLogger } from "@autobots/logging";
import type {
  SpanAttributes,
  SpanLink,
  TelemetryContext,
  TelemetrySpan,
} from "@earendil-works/pi-telemetry";
import type { Attributes, Context, Link, Span, SpanContext, Tracer } from "@opentelemetry/api";
import type { SpanExporter } from "@opentelemetry/sdk-trace";

// The OTel packages load on demand: this module is only reached through a dynamic import, and
// bundling inlines it, so static imports here would still load with every server bundle.
const { ROOT_CONTEXT, SpanStatusCode, trace } = await import("@opentelemetry/api");

// Allowlist metadata: unknown attributes (including future Pi payload fields) stay private.
const safeAttributes = new Set([
  "autobots.bot.id",
  "autobots.run.id",
  "autobots.routine.id",
  "pi.ai.operation",
  "pi.ai.provider",
  "pi.ai.model",
  "pi.ai.api",
  "pi.ai.streaming",
  "pi.ai.response.stop_reason",
  "pi.ai.usage.input_tokens",
  "pi.ai.usage.output_tokens",
  "pi.ai.usage.cache_read_tokens",
  "pi.ai.usage.cache_write_tokens",
  "pi.ai.usage.reasoning_tokens",
  "pi.ai.usage.total_tokens",
  "pi.ai.usage.cost",
  "pi.agent.tool.name",
  "pi.agent.tool.success",
]);
const contentAttributes = new Set([
  "pi.ai.prompt",
  "pi.ai.response",
  "pi.agent.tool.arguments",
  "pi.agent.tool.result",
]);

function attributes(values: SpanAttributes = {}, captureContent: boolean): Attributes {
  return Object.fromEntries(
    Object.entries(values)
      .filter(
        ([key, value]) =>
          value !== undefined &&
          (safeAttributes.has(key) || (captureContent && contentAttributes.has(key))),
      )
      .map(([key, value]) => [key, Array.isArray(value) ? [...value] : value]),
  ) as Attributes;
}

/** The OTel span behind each Pi context this bridge hands out, so a Pi span link can name it. */
const spanContexts = new WeakMap<TelemetryContext, SpanContext>();

/** A link to a context from another telemetry adapter has no OTel span to point at; drop it. */
function links(values: readonly SpanLink[] = [], captureContent: boolean): Link[] {
  return values.flatMap((link) => {
    const context = spanContexts.get(link.context);
    return context ? [{ context, attributes: attributes(link.attributes, captureContent) }] : [];
  });
}

/** Explicit parent contexts preserve concurrent run/tool hierarchy without global registration. */
export function otelPiContext(
  tracer: Tracer,
  captureContent: boolean,
  ids: SpanAttributes = {},
  parent?: Context,
): TelemetryContext {
  return {
    async startSpan(options, callback) {
      const correlation = {
        ...ids,
        ...Object.fromEntries(
          Object.entries(options.attributes ?? {}).filter(([key]) => key.startsWith("autobots.")),
        ),
      };
      const parentContext = parent ?? correlatedLogContext();
      const span: Span = tracer.startSpan(
        options.name,
        {
          attributes: attributes({ ...options.attributes, ...correlation }, captureContent),
          links: links(options.links, captureContent),
        },
        parentContext,
      );
      const child = otelPiContext(
        tracer,
        captureContent,
        correlation,
        trace.setSpan(parentContext, span),
      );
      const bridge: TelemetrySpan = {
        ...child,
        addLink: (link) => {
          for (const value of links([link], captureContent)) span.addLink(value);
        },
        addEvent: (name, values) => {
          span.addEvent(name, attributes(values, captureContent));
        },
        setAttributes: (values) => {
          span.setAttributes(attributes(values, captureContent));
        },
        setStatus: (status) => {
          span.setStatus({
            code: status.status === "error" ? SpanStatusCode.ERROR : SpanStatusCode.OK,
          });
        },
      };
      spanContexts.set(bridge, span.spanContext());
      try {
        return await callback(bridge);
      } catch (error) {
        // Exception messages/stacks may contain prompts, credentials or tool arguments.
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    },
  };
}

/** The standard protocol variables pick the encoding, the traces one first. Unset stays JSON. */
function loadOtlpTraceExporter() {
  const protocol =
    process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL?.trim() ||
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL?.trim();
  return protocol === "http/protobuf"
    ? import("@opentelemetry/exporter-trace-otlp-proto")
    : import("@opentelemetry/exporter-trace-otlp-http");
}

/**
 * The SDK reports a refused export nowhere. Warns when exports start failing, then stays quiet
 * until one succeeds again, so a collector outage is one line rather than one per batch.
 */
export function warnOnFailedExport(exporter: SpanExporter): SpanExporter {
  let failing = false;
  return {
    export: (spans, done) =>
      exporter.export(spans, (result) => {
        // ExportResultCode.SUCCESS is 0; its package is not a direct dependency.
        const failed = result.code !== 0;
        if (failed && !failing) {
          // The status and its text only: the error's other fields come from the request and reply.
          const status = (result.error as { code?: unknown } | undefined)?.code;
          getLogger().warn("OTLP trace export failed", { status, reason: result.error?.message });
        }
        failing = failed;
        done(result);
      }),
    forceFlush: () => exporter.forceFlush?.() ?? Promise.resolve(),
    shutdown: () => exporter.shutdown(),
  };
}

export async function createPiTelemetryExporter() {
  const [
    { BatchSpanProcessor, TracerProvider },
    { OTLPTraceExporter },
    { resourceFromAttributes },
  ] = await Promise.all([
    import("@opentelemetry/sdk-trace"),
    loadOtlpTraceExporter(),
    import("@opentelemetry/resources"),
  ]);
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      "service.name": process.env.OTEL_SERVICE_NAME?.trim() || "autobots-worker",
    }),
    // The exporter honors standard OTLP endpoint and header env vars, including /v1/traces.
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: warnOnFailedExport(new OTLPTraceExporter()),
        exportTimeoutMillis: 2_000,
      }),
    ],
  });
  return {
    context: otelPiContext(
      provider.getTracer("autobots.pi", "0.87.1"),
      process.env.OTEL_CAPTURE_CONTENT === "true",
    ),
    shutdown: () => provider.shutdown(),
  };
}

function correlatedLogContext(): Context {
  const log = getLogContext();
  const traceId = log["trace.id"];
  const spanId = log["span.id"];
  if (
    typeof traceId !== "string" ||
    !/^[a-f0-9]{32}$/.test(traceId) ||
    /^0+$/.test(traceId) ||
    typeof spanId !== "string" ||
    !/^[a-f0-9]{16}$/.test(spanId) ||
    /^0+$/.test(spanId)
  )
    return ROOT_CONTEXT;
  return trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: 1, isRemote: true });
}
