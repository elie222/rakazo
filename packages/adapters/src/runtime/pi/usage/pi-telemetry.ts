import { AsyncLocalStorage } from "node:async_hooks";
import type { SpanAttributes, TelemetryContext, TelemetrySpan } from "@earendil-works/pi-telemetry";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { REDACTED_MARKER, redactSecrets } from "@rakazo/core";

const current = new AsyncLocalStorage<{
  span: TelemetryContext;
  omitContent: boolean;
  secrets: readonly string[];
}>();

type RunContent = Pick<AgentRunRequest, "privateContent"> & {
  tools?: readonly { name: string }[];
};

// A one-time position can recur in later model prompts, answers and tool arguments.
export function omitRunContent(request: RunContent) {
  return (
    request.privateContent === true ||
    !!request.tools?.some((tool) => tool.name === "get_current_location")
  );
}

let exporter: Promise<{ context: TelemetryContext; shutdown(): Promise<void> }> | undefined;

/** Disabled deployments never load or initialize the OTel SDK. */
export async function withPiTelemetry<T>(
  request: Pick<AgentRunRequest, "botId" | "runId" | "routineId" | "secrets"> & RunContent,
  work: (span?: TelemetrySpan) => Promise<T>,
): Promise<T> {
  if (
    !process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() &&
    !process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim()
  ) {
    return work();
  }
  exporter ??= import("./pi-telemetry-otel.js").then(({ createPiTelemetryExporter }) =>
    createPiTelemetryExporter(),
  );
  const pending = exporter;
  let telemetry: TelemetryContext;
  try {
    telemetry = (await pending).context;
  } catch {
    if (exporter === pending) exporter = undefined;
    // Invalid optional observability configuration must not fail a run or log headers.
    return work();
  }
  const omitContent = omitRunContent(request);
  return telemetry.startSpan(
    {
      name: "rakazo.agent.run",
      attributes: {
        "rakazo.bot.id": request.botId,
        "rakazo.run.id": request.runId,
        "rakazo.routine.id": request.routineId ?? undefined,
      },
    },
    (span) => current.run({ span, omitContent, secrets: request.secrets ?? [] }, () => work(span)),
  );
}

export function withPiTelemetrySpan<T>(
  name: string,
  attributes: SpanAttributes,
  work: (span?: TelemetrySpan) => Promise<T>,
): Promise<T> {
  const parent = current.getStore();
  if (!parent) return work();
  return parent.span.startSpan({ name, attributes }, (span) =>
    current.run({ ...parent, span }, () => work(span)),
  );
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

/** Content serialization is optional and must never interrupt model/tool execution. */
export function recordPiTelemetryContent(
  span: TelemetrySpan | undefined,
  key: string,
  value: unknown,
): void {
  const run = current.getStore();
  if (!span || run?.omitContent || process.env.OTEL_CAPTURE_CONTENT !== "true") return;
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return;
    const secrets = run?.secrets;
    span.setAttributes({ [key]: secrets?.length ? redactContent(json, secrets) : json });
  } catch {
    /* Non-serializable content is omitted. */
  }
}

// Visit the actual JSON payload so custom serializers and repeated references are covered.
// The reviver sees decoded strings and keys, before JSON escaping can hide a match.
function redactContent(json: string, runSecrets: readonly string[]): string {
  // Tool text can itself contain JSON, even after decoding the outer span payload.
  const secrets = runSecrets.flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)]);

  function redactText(text: string): string {
    // A credential can itself be JSON. Match it before parsing changes its formatting.
    const clean = redactSecrets(text, secrets);
    if (!clean.includes("\\") || !/^\s*["{[]/.test(clean)) return clean;
    try {
      // Tool results can wrap other JSON results, each with its own escaping.
      return redactSecrets(JSON.stringify(JSON.parse(clean, revive)), secrets);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Truncation or replacing a numeric code can leave deeper escapes unreadable.
      return REDACTED_MARKER;
    }
  }

  function revive(_key: string, value: unknown): unknown {
    if (typeof value === "string") return redactText(value);
    if (value === null || typeof value !== "object") {
      const text = String(value);
      const clean = redactSecrets(text, secrets);
      return clean === text ? value : clean;
    }
    if (Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redactText(key), item]));
  }
  return JSON.stringify(JSON.parse(json, revive));
}
