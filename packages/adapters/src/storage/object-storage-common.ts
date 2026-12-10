import { isLocalhostOrLoopbackIp } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";

/** Upload part size: large enough that most homes are one request, small enough to hold in memory. */
export const PART_BYTES = 16 * 1024 * 1024;
/**
 * Parts of one object sent at once: enough to keep a slow link busy while each part waits on its
 * round trips. An upload holds about one part more than this in memory.
 */
export const PART_CONCURRENCY = 3;

export interface ObjectStorageTarget {
  bucket: string;
  /** Service URL; empty uses the backend's default endpoint. */
  endpoint?: string;
  /** Prepended to every key, so one bucket can hold several deployments. */
  prefix: string;
}

/** The store failed in a way that passes, such as an outage, throttling or a dropped connection. */
export class ObjectStorageUnavailableError extends ClientError {
  constructor(options?: ErrorOptions) {
    super(
      "SERVICE_UNAVAILABLE",
      "File storage is not responding. Try again in a moment.",
      "SERVICE_UNAVAILABLE",
      options,
    );
    this.name = "ObjectStorageUnavailableError";
  }
}

export interface ObjectStorageConnection extends ObjectStorageTarget {
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * The endpoint a deployment points object storage at, refusing one that would carry the signed
 * requests, and the files they hold, in clear text. Plain `http` stays usable for a service on
 * this machine, such as the Azure storage emulator, or for a network the operator names as
 * trusted, as `INFISICAL_ALLOW_INSECURE_HTTP` already does for the secret store.
 */
/** The dotted IPv4 an IPv4-mapped IPv6 hostname stands for, when it is one. */
function mappedIpv4(hostname: string): string | undefined {
  const match = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/i.exec(hostname);
  if (!match) return undefined;
  const high = Number.parseInt(match[1] ?? "", 16);
  const low = Number.parseInt(match[2] ?? "", 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}
function objectStorageEndpoint(env: NodeJS.ProcessEnv): string | undefined {
  const endpoint = env.OBJECT_STORAGE_ENDPOINT?.trim();
  if (!endpoint) return undefined;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("OBJECT_STORAGE_ENDPOINT must be an http(s) URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("OBJECT_STORAGE_ENDPOINT must be an http(s) URL");
  // `https:/account` parses as a URL whose host is "account", so ask for the separator the
  // operator meant rather than accepting a typo as a different storage host.
  if (!endpoint.includes("://"))
    throw new Error("OBJECT_STORAGE_ENDPOINT must be an http(s) URL with :// after the scheme");
  // An IPv4-mapped IPv6 address for a loopback IPv4 is still this machine.
  const mapped = mappedIpv4(url.hostname);
  const loopback =
    isLocalhostOrLoopbackIp(url.hostname) ||
    (mapped !== undefined && isLocalhostOrLoopbackIp(mapped));
  if (url.protocol === "http:" && !loopback && env.OBJECT_STORAGE_ALLOW_INSECURE_HTTP !== "true")
    throw new Error(
      "OBJECT_STORAGE_ENDPOINT must use https; set OBJECT_STORAGE_ALLOW_INSECURE_HTTP=true only for a storage service on a network you trust",
    );
  // Backends check for a lowercase https prefix, so normalize the scheme and host from the parsed
  // URL while keeping the path as the operator wrote it (a bare origin stays without a trailing
  // slash, which is how the setting has always been read).
  return `${url.protocol}//${url.host}${url.pathname === "/" ? "" : url.pathname}${url.search}`;
}

/**
 * The `OBJECT_STORAGE_*` settings every backend shares, apart from credentials: the bucket turns
 * object storage on, the endpoint overrides the backend's default and the prefix keeps one bucket
 * per deployment. `OBJECT_STORAGE_BUCKET` unset means object storage is off.
 */
export function objectStorageTargetFromEnv(
  env: NodeJS.ProcessEnv,
): ObjectStorageTarget | undefined {
  const bucket = env.OBJECT_STORAGE_BUCKET?.trim();
  if (!bucket) return undefined;
  const endpoint = objectStorageEndpoint(env);
  const prefix = (env.OBJECT_STORAGE_PREFIX?.trim() ?? "").replace(/^\/+|\/+$/g, "");
  return { bucket, endpoint, prefix: prefix ? `${prefix}/` : "" };
}

/**
 * The shared settings plus key-based credentials. Credentials are required rather than taken from
 * an SDK's default chain, so object storage never borrows credentials configured for something
 * else. Backends that authenticate differently, such as the Azure backend's Entra ID kinds, read
 * their own credentials and take only the target from {@link objectStorageTargetFromEnv}.
 */
export function objectStorageConnectionFromEnv(
  env: NodeJS.ProcessEnv,
): ObjectStorageConnection | undefined {
  const target = objectStorageTargetFromEnv(env);
  if (!target) return undefined;
  const accessKeyId = env.OBJECT_STORAGE_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.OBJECT_STORAGE_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey)
    throw new Error(
      "OBJECT_STORAGE_ACCESS_KEY_ID and OBJECT_STORAGE_SECRET_ACCESS_KEY are required with OBJECT_STORAGE_BUCKET",
    );
  return { ...target, accessKeyId, secretAccessKey };
}

/** Regroups a stream into buffers of exactly `size` bytes, except a shorter last one. */
export async function* parts(
  source: AsyncIterable<Uint8Array>,
  size: number,
): AsyncGenerator<Buffer> {
  let held: Buffer[] = [];
  let length = 0;
  for await (const chunk of source) {
    let rest = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    while (length + rest.length >= size) {
      const take = size - length;
      held.push(rest.subarray(0, take));
      yield Buffer.concat(held);
      held = [];
      length = 0;
      rest = rest.subarray(take);
    }
    if (rest.length) {
      // Copy: callers may reuse the buffers they yield.
      held.push(Buffer.from(rest));
      length += rest.length;
    }
  }
  if (length) yield Buffer.concat(held);
}

/**
 * Uploads `read`, then the rest of `source`, as parts numbered in stream order, with up to
 * `PART_CONCURRENCY` sending at once, and returns each upload's answer in part order whatever order
 * they finish in. After a failure no further part starts, and the first failure is thrown only once
 * the parts already sending have settled, so the caller can abort with nothing still in flight.
 */
export async function uploadParts<T>(
  read: readonly Buffer[],
  source: AsyncIterator<Buffer>,
  upload: (bytes: Buffer, partNumber: number) => Promise<T>,
): Promise<T[]> {
  const answers: T[] = [];
  const sending = new Set<Promise<void>>();
  let failure: { error: unknown } | undefined;
  const start = (bytes: Buffer, partNumber: number) => {
    const sent: Promise<void> = upload(bytes, partNumber)
      .then(
        (answer) => {
          answers[partNumber - 1] = answer;
        },
        (error: unknown) => {
          failure ??= { error };
        },
      )
      .finally(() => sending.delete(sent));
    sending.add(sent);
  };
  try {
    for (let partNumber = 1; ; partNumber += 1) {
      while (sending.size >= PART_CONCURRENCY && !failure) await Promise.race(sending);
      if (failure) break;
      const next =
        partNumber <= read.length
          ? { done: false as const, value: read[partNumber - 1]! }
          : await source.next();
      if (next.done || failure) break;
      start(next.value, partNumber);
    }
  } finally {
    // A source that fails while parts are sending waits for them too.
    await Promise.all(sending);
  }
  if (failure) throw failure.error;
  return answers;
}
