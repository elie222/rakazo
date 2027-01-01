import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { AnalyticsScreen } from "@rakazo/contracts";
import {
  CORRELATION_TAG_KEYS,
  isMonitoringUserId,
  sanitizeMonitoringEvent,
  scrubMonitoringText,
  stripMonitoringUrl,
} from "@rakazo/logging/monitoring";

const decompress = promisify(gunzip);
const MAX_BYTES = 1024 * 1024;
const MAX_ITEMS = 20;
const UPDATE_FAILURES = new Set<unknown>(["signature", "other", "install-on-quit"]);
const DESKTOP_PLATFORMS = new Set<unknown>(["darwin", "win32", "linux"]);
const DESKTOP_ARCHES = new Set<unknown>(["arm64", "x64", "ia32"]);
const MICROPHONE_SOURCES = new Set<unknown>(["call-audio", "live-capture", "dictation"]);
const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function safeFrame(value: unknown): Record<string, unknown> {
  const frame = object(value);
  const result: Record<string, unknown> = {};
  for (const key of [
    "function",
    "module",
    "filename",
    "abs_path",
    "instruction_addr",
    "symbol_addr",
    "image_addr",
    "addr_mode",
    "package",
  ]) {
    if (typeof frame[key] === "string") result[key] = stripMonitoringUrl(frame[key]);
  }
  for (const key of ["lineno", "colno", "in_app"]) {
    if (typeof frame[key] === "number" || typeof frame[key] === "boolean") result[key] = frame[key];
  }
  return result;
}

/** Reconstruct an allowlist rather than trusting arbitrary SDK context, tags or attachments. */
export function sanitizeNativeEvent(
  value: unknown,
  surface: "mobile" | "desktop" | "web",
): Record<string, unknown> {
  const input = object(value);
  const event: Record<string, unknown> = {
    level: input.level === "fatal" ? "fatal" : "error",
    tags: { surface },
  };
  for (const key of ["event_id", "platform", "release", "dist", "message"]) {
    if (typeof input[key] === "string") event[key] = scrubMonitoringText(input[key]).slice(0, 8192);
  }
  if (typeof input.timestamp === "number" || typeof input.timestamp === "string")
    event.timestamp = input.timestamp;
  const values = object(input.exception).values;
  if (Array.isArray(values))
    event.exception = {
      values: values.slice(0, 10).map((value) => {
        const source = object(value);
        const exception: Record<string, unknown> = {};
        for (const key of ["type", "value", "module"]) {
          if (typeof source[key] === "string")
            exception[key] = scrubMonitoringText(source[key]).slice(0, 8192);
        }
        const frames = object(source.stacktrace).frames;
        if (Array.isArray(frames))
          exception.stacktrace = { frames: frames.slice(-200).map(safeFrame) };
        const mechanism = object(source.mechanism);
        exception.mechanism = {
          type: typeof mechanism.type === "string" ? scrubMonitoringText(mechanism.type) : "native",
          handled: mechanism.handled === true,
        };
        return exception;
      }),
    };
  const tags = object(input.tags);
  const safeTags = event.tags as Record<string, string>;
  if (
    surface === "mobile" &&
    (tags["mobile.platform"] === "ios" || tags["mobile.platform"] === "android")
  )
    safeTags["mobile.platform"] = tags["mobile.platform"];
  if (surface === "mobile" && tags["startup.previous_launch"] === "true")
    safeTags["startup.previous_launch"] = "true";
  // The app sets a coarse screen name, never a route param; this rejects anything else.
  // A replayed startup error carries the current launch's screen, not the one it happened on.
  if (
    surface === "mobile" &&
    tags["startup.previous_launch"] !== "true" &&
    (tags.screen === "other" || AnalyticsScreen.safeParse(tags.screen).success)
  )
    safeTags.screen = tags.screen as string;
  if (surface === "mobile" && MICROPHONE_SOURCES.has(tags.source))
    safeTags.source = tags.source as string;
  if (surface === "desktop") {
    if (DESKTOP_PLATFORMS.has(tags["desktop.platform"]))
      safeTags["desktop.platform"] = tags["desktop.platform"] as string;
    if (DESKTOP_ARCHES.has(tags["desktop.arch"]))
      safeTags["desktop.arch"] = tags["desktop.arch"] as string;
    const crashCode = tags["crash.code"];
    const crashLocation = tags["crash.location"];
    if (typeof crashCode === "string" && /^0x[0-9a-f]{1,8}$/.test(crashCode))
      safeTags["crash.code"] = crashCode;
    if (
      typeof crashLocation === "string" &&
      /^[a-zA-Z0-9._-]{1,64}\+0x[0-9a-f]{1,12}$/.test(crashLocation)
    )
      safeTags["crash.location"] = crashLocation;
    const name = tags["process.name"];
    const exitCode = tags["process.exit_code"];
    if (typeof name === "string" && /^[a-zA-Z0-9_. -]{1,100}$/.test(name))
      safeTags["process.name"] = name;
    if (typeof exitCode === "string" && /^-?\d{1,10}$/.test(exitCode))
      safeTags["process.exit_code"] = exitCode;
    const route = tags["renderer.route"];
    const uptime = tags["renderer.uptime_min"];
    const memory = tags["renderer.memory_mb"];
    if (
      typeof route === "string" &&
      /^(\/[a-z:-]{0,24})+$|^[a-z-]{1,20}:$|^unknown$/.test(route) &&
      route.length <= 100
    )
      safeTags["renderer.route"] = route;
    if (typeof uptime === "string" && /^\d{1,7}$/.test(uptime))
      safeTags["renderer.uptime_min"] = uptime;
    if (typeof memory === "string" && /^\d{1,6}(,\d{1,6}){0,9}$/.test(memory))
      safeTags["renderer.memory_mb"] = memory;
    if (UPDATE_FAILURES.has(tags["update.failure"]))
      safeTags["update.failure"] = tags["update.failure"] as string;
    const channel = tags["ipc.channel"];
    if (typeof channel === "string" && /^(macApps|desktop(\.[a-zA-Z]{1,24}){2,3})$/.test(channel))
      safeTags["ipc.channel"] = channel;
  }
  for (const key of [...CORRELATION_TAG_KEYS, "operation"]) {
    const value = tags[key];
    if (typeof value === "string" && value.length <= 200 && /^[a-zA-Z0-9_.:-]+$/.test(value))
      safeTags[key] = value;
  }
  const images = object(input.debug_meta).images;
  if (Array.isArray(images))
    event.debug_meta = {
      images: images.slice(0, 100).map((image) => {
        const source = object(image);
        const safeImage: Record<string, string | number> = {};
        for (const key of [
          "type",
          "code_file",
          "debug_file",
          "debug_id",
          // Android identifies its R8 mapping by `uuid`, not `debug_id`.
          "uuid",
          "code_id",
          "image_addr",
          "image_size",
          "arch",
        ]) {
          const value = source[key];
          if (typeof value === "string") safeImage[key] = stripMonitoringUrl(value);
          else if (typeof value === "number") safeImage[key] = value;
        }
        return safeImage;
      }),
    };
  // Native code records breadcrumbs the app's own filter never sees.
  if (surface === "mobile") event.breadcrumbs = input.breadcrumbs;
  const pageUrl = object(input.request).url;
  if (surface === "web" && typeof pageUrl === "string") event.request = { url: pageUrl };
  if (surface !== "web" && !event.message && !event.exception)
    event.message = `${surface} native process crashed`;
  // Never attribute a cached crash from an earlier native session to the current signed-in user.
  const userId = object(input.user).id;
  return sanitizeMonitoringEvent(
    event,
    tags["startup.previous_launch"] !== "true" &&
      (input.platform === "javascript" || input.platform === "node") &&
      isMonitoringUserId(userId)
      ? userId
      : undefined,
  );
}

interface EnvelopeItem {
  header: Record<string, unknown>;
  payload: unknown;
}

/**
 * Rebuild Sentry's length-delimited envelope from only the item types that have a sanitizer; the
 * rest, such as attachments, are skipped without decoding their contents.
 */
export function rebuildEnvelope(
  data: Uint8Array,
  safeHeader: (header: Record<string, unknown>) => Record<string, unknown>,
  sanitizers: Record<string, (payload: unknown) => EnvelopeItem | undefined>,
): Uint8Array | undefined {
  let offset = 0;
  const line = () => {
    const start = offset;
    while (offset < data.length && data[offset] !== 10) offset++;
    const value = data.subarray(start, offset);
    if (offset < data.length) offset++;
    return value;
  };
  const json = (bytes: Uint8Array): unknown => JSON.parse(decoder.decode(bytes));
  const output = [JSON.stringify(safeHeader(object(json(line()))))];
  let kept = 0;
  while (offset < data.length) {
    const header = object(json(line()));
    let payload: Uint8Array;
    if (header.length !== undefined) {
      if (
        !Number.isSafeInteger(header.length) ||
        (header.length as number) < 0 ||
        (header.length as number) > data.length - offset
      )
        throw new Error("Invalid envelope length");
      const start = offset;
      offset += header.length as number;
      payload = data.subarray(start, offset);
      if (offset < data.length && data[offset++] !== 10)
        throw new Error("Invalid envelope boundary");
    } else {
      payload = line();
    }
    const type = header.type;
    if (typeof type !== "string" || !Object.hasOwn(sanitizers, type)) continue;
    if (++kept > MAX_ITEMS) throw new Error("Too many envelope items");
    const item = sanitizers[type]!(json(payload));
    if (!item) continue;
    const body = JSON.stringify(item.payload);
    output.push(
      JSON.stringify({ type, ...item.header, length: encoder.encode(body).length }),
      body,
    );
  }
  return output.length > 1 ? encoder.encode(`${output.join("\n")}\n`) : undefined;
}

export async function sanitizeNativeEnvelope(
  bytes: Uint8Array,
  encoding: string | undefined,
  surface: "mobile" | "desktop",
  target: { dsn: string; environment?: string | null },
): Promise<Uint8Array> {
  if (encoding && encoding !== "gzip" && encoding !== "identity")
    throw new Error("Unsupported envelope encoding");
  const data =
    encoding === "gzip" ? await decompress(bytes, { maxOutputLength: MAX_BYTES }) : bytes;
  if (data.length > MAX_BYTES) throw new Error("Envelope too large");
  const envelope = rebuildEnvelope(data, () => ({ dsn: target.dsn }), {
    event: (payload) => {
      const event = sanitizeNativeEvent(payload, surface);
      if (target.environment) event.environment = scrubMonitoringText(target.environment);
      return { header: {}, payload: event };
    },
  });
  if (!envelope) throw new Error("No error events");
  return envelope;
}
