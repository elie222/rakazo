import { readFileSync } from "node:fs";
import type { ListedObject, ObjectStorage } from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";

/** Upload part size: large enough that most homes are one request, small enough to hold in memory. */
const PART_BYTES = 16 * 1024 * 1024;
/**
 * Parts of one object sent at once: enough to keep a slow link busy while each part waits on its
 * round trips. An upload holds about one part more than this in memory.
 */
const PART_CONCURRENCY = 3;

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
 * The `OBJECT_STORAGE_*` settings every backend shares, apart from credentials: the bucket turns
 * object storage on, the endpoint overrides the backend's default and the prefix keeps one bucket
 * per deployment. `OBJECT_STORAGE_BUCKET` unset means object storage is off.
 */
export function objectStorageTargetFromEnv(
  env: NodeJS.ProcessEnv,
): ObjectStorageTarget | undefined {
  const bucket = env.OBJECT_STORAGE_BUCKET?.trim();
  if (!bucket) return undefined;
  const endpoint = env.OBJECT_STORAGE_ENDPOINT?.trim() || undefined;
  if (endpoint && !/^https?:\/\//.test(endpoint))
    throw new Error("OBJECT_STORAGE_ENDPOINT must be an http(s) URL");
  const prefix = (env.OBJECT_STORAGE_PREFIX?.trim() ?? "").replace(/^\/+|\/+$/g, "");
  return { bucket, endpoint, prefix: prefix ? `${prefix}/` : "" };
}

/**
 * The shared settings plus key-based credentials. Credentials are required rather than taken from
 * an SDK's default chain, so object storage never borrows credentials configured for something
 * else. The kinds `OBJECT_STORAGE_AUTH` names instead of a key read their own credentials and take
 * only the target from {@link objectStorageTargetFromEnv}.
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

/**
 * The SDKs read the federated token on each exchange; prove the file is readable while the settings
 * are parsed, so a missing mount fails at startup instead of on the first home save.
 */
export function assertFederatedTokenReadable(tokenFile: string): void {
  try {
    readFileSync(tokenFile);
  } catch (error) {
    throw new Error(
      `OBJECT_STORAGE_FEDERATED_TOKEN_FILE could not be read: ${(error as Error).message}`,
    );
  }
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
export async function uploadParts<T, Input>(
  read: readonly Input[],
  source: AsyncIterator<Input>,
  upload: (bytes: Input, partNumber: number) => Promise<T>,
): Promise<T[]> {
  const answers: T[] = [];
  const sending = new Set<Promise<void>>();
  let failure: { error: unknown } | undefined;
  const start = (bytes: Input, partNumber: number) => {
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

/**
 * Splits `body` into `PART_BYTES` chunks and chooses a single-request write when the whole body
 * fits in one part, or a multipart upload otherwise, always closing the underlying iterator.
 */
export async function writePartitionedObject(
  body: AsyncIterable<Uint8Array>,
  signal: AbortSignal | undefined,
  handlers: {
    writeSingle: (bytes: Buffer) => Promise<void>;
    writeMultipart: (initialParts: [Buffer, Buffer], rest: AsyncIterator<Buffer>) => Promise<void>;
  },
): Promise<void> {
  const source = parts(body, PART_BYTES)[Symbol.asyncIterator]();
  // Closing the source stops packing and releases any file it holds open, on every path.
  try {
    const first = await source.next();
    const second = first.done ? first : await source.next();
    signal?.throwIfAborted();
    if (second.done) {
      await handlers.writeSingle(first.done ? Buffer.alloc(0) : first.value);
      return;
    }
    await handlers.writeMultipart(
      [(first as IteratorYieldResult<Buffer>).value, second.value],
      source,
    );
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    await source.return?.(undefined);
  }
}

/** Shared key-prefix and put/putIfAbsent write routing for partitioned object storage backends. */
export abstract class PartitionedObjectStorage implements ObjectStorage {
  protected abstract readonly prefix: string;

  protected key(key: string): string {
    return `${this.prefix}${key}`;
  }

  put(key: string, body: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<void> {
    return this.write(key, body, false, signal);
  }

  putIfAbsent(key: string, body: AsyncIterable<Uint8Array>): Promise<void> {
    return this.write(key, body, true);
  }

  protected abstract write(
    key: string,
    body: AsyncIterable<Uint8Array>,
    createOnly: boolean,
    signal?: AbortSignal,
  ): Promise<void>;

  abstract get(key: string, signal?: AbortSignal): AsyncGenerator<Uint8Array>;
  abstract list(prefix: string, signal?: AbortSignal): AsyncGenerator<ListedObject>;
  abstract delete(keys: readonly string[], signal?: AbortSignal): Promise<void>;
}
