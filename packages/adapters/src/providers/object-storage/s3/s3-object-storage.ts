import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import type { Socket } from "node:net";
import type { Duplex, Readable } from "node:stream";
import { addAbortSignal } from "node:stream";
import type * as S3Sdk from "@aws-sdk/client-s3";
import type { ObjectStorage } from "@rakazo/adapter-kit";
import { warnExpectedFailure } from "@rakazo/logging";
import type { ObjectStorageConnection } from "../../../storage/object-storage-common.js";
import {
  ObjectStorageUnavailableError,
  objectStorageConnectionFromEnv,
  PART_BYTES,
  parts,
  uploadParts,
} from "../../../storage/object-storage-common.js";

const DELETE_BATCH = 1000;
/**
 * The SDK waits forever by default, and its own socket limit stops once response headers arrive,
 * so a store that stops answering, before or during a body, would keep each computer's sleep job,
 * and the maintenance slot it holds, waiting for good. Sockets therefore fail after this long
 * without traffic, from connect to the end of the body. It counts inactivity, not duration: a
 * large transfer keeps its socket busy.
 */
const IDLE_SOCKET_TIMEOUT_MS = 60_000;
/** The SDK's own default per origin. */
const MAX_SOCKETS = 50;

/**
 * Makes this the only owner of the socket's inactivity timer. The SDK and Node's agent call
 * `setTimeout` on sockets to re-arm the timer, turn it off, or attach a callback that destroys the
 * socket even while its reader has paused it; those calls do nothing here, and the timeout event
 * reaches only this handler.
 */
function failWhenIdle<T extends Duplex | null | undefined>(socket: T, idleMs: number): T {
  if (!socket) return socket;
  const tcp = socket as unknown as Socket;
  const arm = tcp.setTimeout.bind(tcp);
  let waitedOnReader = false;
  const onIdle = () => {
    // A reader that stopped pulling (backpressure) paused the socket; the store is not stalled.
    // Once it pulls again, the store gets a full period before silence counts, so a stall is
    // caught within twice the limit.
    if (tcp.isPaused() || waitedOnReader) {
      waitedOnReader = tcp.isPaused();
      arm(idleMs);
      return;
    }
    tcp.destroy(
      Object.assign(new Error(`Object storage sent nothing for ${idleMs} ms`), {
        code: "ETIMEDOUT",
      }),
    );
  };
  arm(idleMs);
  tcp.setTimeout = () => tcp;
  const emit = tcp.emit.bind(tcp);
  tcp.emit = ((event: string | symbol, ...args: unknown[]) => {
    if (event !== "timeout") return emit(event, ...args);
    onIdle();
    return true;
  }) as typeof tcp.emit;
  return socket;
}

/**
 * Connection options for the S3 client. The idle limit starts when a socket exists, so a request
 * waiting for one of the pooled sockets is never failed for the wait, and it also bounds connecting.
 */
export function objectStorageRequestHandler(idleMs = IDLE_SOCKET_TIMEOUT_MS) {
  const options = { keepAlive: true, maxSockets: MAX_SOCKETS };
  class IdleHttpAgent extends HttpAgent {
    override createConnection(...args: Parameters<HttpAgent["createConnection"]>) {
      return failWhenIdle(super.createConnection(...args), idleMs);
    }
  }
  class IdleHttpsAgent extends HttpsAgent {
    override createConnection(...args: Parameters<HttpsAgent["createConnection"]>) {
      return failWhenIdle(super.createConnection(...args), idleMs);
    }
  }
  return { httpAgent: new IdleHttpAgent(options), httpsAgent: new IdleHttpsAgent(options) };
}

const PASSING_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const PASSING_NAMES = new Set([
  "SlowDown",
  "ServiceUnavailable",
  "InternalError",
  "RequestTimeout",
]);
const PASSING_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

/** A failure that outlasted the SDK's own retries but says the store, not the request, is at fault. */
export function isPassingStorageFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const failure = error as Error & { code?: unknown; $metadata?: { httpStatusCode?: number } };
  const status = failure.$metadata?.httpStatusCode;
  return (
    (status !== undefined && PASSING_STATUSES.has(status)) ||
    PASSING_NAMES.has(failure.name) ||
    (typeof failure.code === "string" && PASSING_CODES.has(failure.code))
  );
}

function storageOutage(error: unknown): unknown {
  if (!isPassingStorageFailure(error)) return error;
  const unavailable = new ObjectStorageUnavailableError({ cause: error });
  warnExpectedFailure("object storage unavailable", unavailable);
  return unavailable;
}

export interface S3ObjectStorageConfig extends ObjectStorageConnection {
  region: string;
  /** Address the bucket in the path instead of the host name. */
  pathStyle: boolean;
}

export function objectStorageConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): S3ObjectStorageConfig | undefined {
  const connection = objectStorageConnectionFromEnv(env);
  if (!connection) return undefined;
  const pathStyle = env.OBJECT_STORAGE_PATH_STYLE?.trim().toLowerCase();
  if (pathStyle && pathStyle !== "true" && pathStyle !== "false")
    throw new Error('OBJECT_STORAGE_PATH_STYLE must be "true" or "false"');
  return {
    ...connection,
    region: env.OBJECT_STORAGE_REGION?.trim() || "us-east-1",
    pathStyle: pathStyle === "true",
  };
}

export class S3ObjectStorage implements ObjectStorage {
  private s3?: Promise<{ sdk: typeof S3Sdk; client: S3Sdk.S3Client }>;

  constructor(
    private readonly config: S3ObjectStorageConfig,
    private readonly client?: S3Sdk.S3Client,
  ) {}

  /** The SDK loads on first use, so deployments without object storage never load it. */
  private connect() {
    if (!this.s3) {
      const pending = import("@aws-sdk/client-s3")
        .then((sdk) => ({
          sdk,
          client:
            this.client ??
            new sdk.S3Client({
              region: this.config.region,
              endpoint: this.config.endpoint,
              forcePathStyle: this.config.pathStyle,
              credentials: {
                accessKeyId: this.config.accessKeyId,
                secretAccessKey: this.config.secretAccessKey,
              },
              // Checksums only where the protocol requires them; not every S3-compatible service
              // accepts the newer optional ones.
              requestChecksumCalculation: "WHEN_REQUIRED",
              responseChecksumValidation: "WHEN_REQUIRED",
              requestHandler: objectStorageRequestHandler(),
            }),
        }))
        .catch((error: unknown) => {
          if (this.s3 === pending) this.s3 = undefined;
          throw error;
        });
      this.s3 = pending;
    }
    return this.s3;
  }

  /** The SDK already retries each command; what still fails during an outage is expected. */
  private async send<T>(command: Promise<T>): Promise<T> {
    try {
      return await command;
    } catch (error) {
      throw storageOutage(error);
    }
  }

  private key(key: string) {
    return `${this.config.prefix}${key}`;
  }

  async put(key: string, body: AsyncIterable<Uint8Array>): Promise<void> {
    const { sdk, client } = await this.connect();
    const Bucket = this.config.bucket;
    const Key = this.key(key);
    const source = parts(body, PART_BYTES)[Symbol.asyncIterator]();
    // Closing the source stops packing and releases any file it holds open, on every path.
    try {
      const first = await source.next();
      const second = first.done ? first : await source.next();
      if (second.done) {
        const bytes = first.done ? Buffer.alloc(0) : first.value;
        await this.send(
          client.send(
            new sdk.PutObjectCommand({ Bucket, Key, Body: bytes, ContentLength: bytes.length }),
          ),
        );
        return;
      }
      const { UploadId } = await this.send(
        client.send(new sdk.CreateMultipartUploadCommand({ Bucket, Key })),
      );
      if (!UploadId) throw new Error("Object storage did not start a multipart upload");
      const upload = async (bytes: Buffer, PartNumber: number) => {
        const { ETag } = await this.send(
          client.send(
            new sdk.UploadPartCommand({
              Bucket,
              Key,
              UploadId,
              PartNumber,
              Body: bytes,
              ContentLength: bytes.length,
            }),
          ),
        );
        if (!ETag) throw new Error("Object storage did not acknowledge an upload part");
        return { ETag, PartNumber };
      };
      try {
        // Several parts at a time, so a slow link stays busy.
        const uploaded = await uploadParts(
          [(first as IteratorYieldResult<Buffer>).value, second.value],
          source,
          upload,
        );
        await this.send(
          client.send(
            new sdk.CompleteMultipartUploadCommand({
              Bucket,
              Key,
              UploadId,
              MultipartUpload: { Parts: uploaded },
            }),
          ),
        );
      } catch (error) {
        await client
          .send(new sdk.AbortMultipartUploadCommand({ Bucket, Key, UploadId }))
          .catch(() => undefined);
        throw error;
      }
    } finally {
      await source.return?.(undefined);
    }
  }

  async *get(key: string, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    signal?.throwIfAborted();
    const { sdk, client } = await this.connect();
    const { Body } = await this.send(
      client.send(new sdk.GetObjectCommand({ Bucket: this.config.bucket, Key: this.key(key) }), {
        abortSignal: signal,
      }),
    );
    if (!Body) throw new Error("Object storage returned no body");
    try {
      const stream = Body as Readable;
      yield* signal ? addAbortSignal(signal, stream) : stream;
    } catch (error) {
      signal?.throwIfAborted();
      throw storageOutage(error);
    }
  }

  async signUpload(
    key: string,
    options: { size: number; contentType: string; expiresInSeconds: number },
  ): Promise<{ url: string; headers: Record<string, string> }> {
    const { sdk, client } = await this.connect();
    const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
    // The length and type are signed, so the browser can send only a body of that size.
    // The browser sets Content-Length itself; script cannot, so it is not returned below.
    const url = await getSignedUrl(
      client,
      new sdk.PutObjectCommand({
        Bucket: this.config.bucket,
        Key: this.key(key),
        ContentLength: options.size,
        ContentType: options.contentType,
      }),
      {
        expiresIn: options.expiresInSeconds,
        signableHeaders: new Set(["content-length", "content-type"]),
      },
    );
    return { url, headers: { "Content-Type": options.contentType } };
  }

  async stat(key: string): Promise<{ size: number; lastModified: Date } | undefined> {
    const { sdk, client } = await this.connect();
    try {
      const head = await client.send(
        new sdk.HeadObjectCommand({ Bucket: this.config.bucket, Key: this.key(key) }),
      );
      return { size: head.ContentLength ?? 0, lastModified: head.LastModified ?? new Date(0) };
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404)
        return undefined;
      throw error;
    }
  }

  async *list(
    prefix: string,
    signal?: AbortSignal,
  ): AsyncGenerator<{ key: string; lastModified: Date }> {
    const { sdk, client } = await this.connect();
    let ContinuationToken: string | undefined;
    do {
      signal?.throwIfAborted();
      const page = await this.send(
        client.send(
          new sdk.ListObjectsV2Command({
            Bucket: this.config.bucket,
            Prefix: this.key(prefix),
            ContinuationToken,
          }),
          { abortSignal: signal },
        ),
      );
      for (const object of page.Contents ?? []) {
        if (!object.Key?.startsWith(this.config.prefix)) continue;
        yield {
          key: object.Key.slice(this.config.prefix.length),
          lastModified: object.LastModified ?? new Date(0),
        };
      }
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
  }

  async delete(keys: readonly string[], signal?: AbortSignal): Promise<void> {
    const { sdk, client } = await this.connect();
    for (let start = 0; start < keys.length; start += DELETE_BATCH) {
      signal?.throwIfAborted();
      const { Errors } = await this.send(
        client.send(
          new sdk.DeleteObjectsCommand({
            Bucket: this.config.bucket,
            Delete: {
              Quiet: true,
              Objects: keys
                .slice(start, start + DELETE_BATCH)
                .map((key) => ({ Key: this.key(key) })),
            },
          }),
          { abortSignal: signal },
        ),
      );
      if (Errors?.length) {
        const failure = new Error(`Object storage could not delete ${Errors.length} objects`);
        // Throttling or a server error on every failed object is an outage too; one refusal
        // among them keeps the failure an ordinary error.
        const passing = Errors.every((entry) => entry.Code && PASSING_NAMES.has(entry.Code));
        throw passing ? storageOutage(Object.assign(failure, { name: Errors[0]!.Code })) : failure;
      }
    }
  }
}
