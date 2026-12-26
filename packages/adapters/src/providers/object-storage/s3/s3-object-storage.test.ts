import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { createServer, Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type * as S3Sdk from "@aws-sdk/client-s3";
import { S3Client } from "@aws-sdk/client-s3";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import {
  createLogger,
  createTestSink,
  getLogger,
  installLogger,
  runCorrelatedJob,
} from "@rakazo/logging";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { backupObjects, restoreObjects } from "../../../storage/backup-objects.js";
import {
  MemoryObjectStorage,
  objectStorageConformance,
} from "../../../storage/object-storage.test-support.js";
import { ObjectStorageUnavailableError } from "../../../storage/object-storage-common.js";
import {
  isPassingStorageFailure,
  objectStorageConfigFromEnv,
  objectStorageRequestHandler,
  S3ObjectStorage,
} from "./s3-object-storage.js";

const clientConfigs = vi.hoisted(() => [] as unknown[]);
vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
  const sdk = await importOriginal<typeof S3Sdk>();
  class S3Client extends sdk.S3Client {
    constructor(...args: ConstructorParameters<typeof sdk.S3Client>) {
      clientConfigs.push(args[0]);
      super(...args);
    }
  }
  return { ...sdk, S3Client };
});

/**
 * Just enough of the S3 protocol, path-style, to exercise the adapter offline: single and
 * multipart uploads, reads, paged listings and batch deletes. Signatures are not checked.
 */
function fakeS3() {
  const objects = new Map<string, { body: Buffer; lastModified: Date }>();
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
  const requests: string[] = [];
  /** Part uploads being answered; while `hold` is set, each waits for it before answering. */
  const partsSending: { count: number; hold?: Deferred<void> } = { count: 0 };
  let nextUpload = 0;
  const xml = (value: string) =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const server = createServer(async (req, res) => {
    // Local tools can probe any listening loopback port; every S3 call names a bucket.
    if (req.url === "/") {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://fake");
    const [, bucket, ...rest] = url.pathname.split("/");
    const key = decodeURIComponent(rest.join("/"));
    const query = url.searchParams;
    const send = (status: number, payload: string | Buffer = "", headers = {}) => {
      res.writeHead(status, headers);
      res.end(payload);
    };
    const named = [...query.keys()].filter((name) => name !== "x-id").sort();
    requests.push(
      `${req.method} ${key ? "object" : "bucket"}${named.length ? `?${named.join("&")}` : ""}`,
    );
    if (bucket === "partly-busy-bucket" && req.method === "POST" && query.has("delete"))
      return send(
        200,
        "<DeleteResult><Error><Key>k</Key><Code>SlowDown</Code><Message>Reduce your rate</Message></Error></DeleteResult>",
      );
    if (bucket === "mixed-bucket" && req.method === "POST" && query.has("delete"))
      return send(
        200,
        "<DeleteResult><Error><Key>a</Key><Code>SlowDown</Code></Error><Error><Key>b</Key><Code>AccessDenied</Code></Error></DeleteResult>",
      );
    if (bucket === "busy-bucket")
      return send(503, "<Error><Code>SlowDown</Code><Message>Reduce your rate</Message></Error>");
    if (bucket !== "test-bucket") return send(404, "<Error><Code>NoSuchBucket</Code></Error>");
    if (req.method === "PUT" && query.has("uploadId")) {
      partsSending.count += 1;
      await partsSending.hold?.promise;
      partsSending.count -= 1;
      uploads.get(query.get("uploadId")!)?.parts.set(Number(query.get("partNumber")), body);
      return send(200, "", { ETag: `"part-${query.get("partNumber")}"` });
    }
    if (req.headers["if-none-match"] === "*" && objects.has(key))
      return send(412, "<Error><Code>PreconditionFailed</Code></Error>");
    if (req.method === "PUT") {
      objects.set(key, { body, lastModified: new Date() });
      return send(200, "", { ETag: '"object"' });
    }
    if (req.method === "POST" && query.has("uploads")) {
      const uploadId = `upload-${++nextUpload}`;
      uploads.set(uploadId, { key, parts: new Map() });
      return send(
        200,
        `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xml(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
      );
    }
    if (req.method === "POST" && query.has("uploadId")) {
      const upload = uploads.get(query.get("uploadId")!)!;
      const numbers = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map(
        (match) => Number(match[1]),
      );
      objects.set(upload.key, {
        body: Buffer.concat(numbers.map((number) => upload.parts.get(number)!)),
        lastModified: new Date(),
      });
      uploads.delete(query.get("uploadId")!);
      return send(
        200,
        `<CompleteMultipartUploadResult><Key>${xml(upload.key)}</Key><ETag>"done"</ETag></CompleteMultipartUploadResult>`,
      );
    }
    if (req.method === "DELETE" && query.has("uploadId")) {
      uploads.delete(query.get("uploadId")!);
      return send(204);
    }
    if (req.method === "POST" && query.has("delete")) {
      for (const match of body.toString().matchAll(/<Key>([^<]*)<\/Key>/g))
        objects.delete(
          match[1]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"),
        );
      return send(200, "<DeleteResult></DeleteResult>");
    }
    if (req.method === "GET" && !key && query.get("list-type") === "2") {
      // Two keys a page, so the adapter has to follow continuation tokens.
      const prefix = query.get("prefix") ?? "";
      const all = [...objects.keys()].filter((name) => name.startsWith(prefix)).sort();
      const start = Number(query.get("continuation-token") ?? 0);
      const page = all.slice(start, start + 2);
      const truncated = start + 2 < all.length;
      return send(
        200,
        `<ListBucketResult><Name>${bucket}</Name><Prefix>${xml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><IsTruncated>${truncated}</IsTruncated>${
          truncated ? `<NextContinuationToken>${start + 2}</NextContinuationToken>` : ""
        }${page
          .map(
            (name) =>
              `<Contents><Key>${xml(name)}</Key><LastModified>${objects.get(name)!.lastModified.toISOString()}</LastModified><Size>${objects.get(name)!.body.length}</Size></Contents>`,
          )
          .join("")}</ListBucketResult>`,
      );
    }
    if (req.method === "GET") {
      const object = objects.get(key);
      if (!object)
        return send(404, "<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>");
      return send(200, object.body, { "Content-Length": object.body.length });
    }
    send(400, "<Error><Code>BadRequest</Code></Error>");
  });
  return { server, objects, requests, partsSending };
}

const fake = fakeS3();
let endpoint = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => fake.server.close(resolve));
});

function storage(prefix = "", bucket = "test-bucket") {
  return new S3ObjectStorage({
    bucket,
    endpoint,
    region: "us-east-1",
    accessKeyId: "fake-access-key",
    secretAccessKey: "fake-secret-key",
    prefix,
    pathStyle: true,
  });
}

let run = 0;
describe("S3ObjectStorage", () => {
  objectStorageConformance(async () => storage(`run-${++run}/`));

  it("preflights every file and conflict, then restores into the target prefix only", async () => {
    const directory = await mkdtemp(join(tmpdir(), "object-backup-"));
    try {
      const from = storage("source/");
      const to = storage("target/");
      const home = "homes/example/revision";
      const file = "artifacts/example/content";
      await from.put(home, Readable.from([Buffer.from("home")]));
      await from.put(file, Readable.from([Buffer.from("file")]));
      const checksum = await backupObjects(from, new Set([home, file]), directory);
      const restore = () => restoreObjects(to, directory, checksum);
      await writeFile(join(directory, "1"), "oops");
      await expect(restore()).rejects.toThrow("Invalid object backup");
      expect(fake.objects.has(`target/${home}`)).toBe(false);
      await writeFile(join(directory, "1"), "file");
      await to.put(file, Readable.from([Buffer.from("keep")]));
      await expect(restore()).rejects.toThrow("Refusing to replace");
      expect(fake.objects.has(`target/${home}`)).toBe(false);
      expect(fake.objects.get(`target/${file}`)?.body.toString()).toBe("keep");
      await to.delete([file]);
      await restore();
      await restore();
      expect(fake.objects.get(`target/${home}`)?.body.toString()).toBe("home");
      expect(fake.objects.get(`target/${file}`)?.body.toString()).toBe("file");
      await writeFile(join(directory, "manifest.json"), "[]");
      await expect(restore()).rejects.toThrow("manifest does not match");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([1, 17 * 1024 * 1024])(
    "rejects a concurrent create when restoring %i bytes",
    async (size) => {
      const target = storage("race/");
      await target.put("existing", Readable.from([Buffer.from("keep")]));
      await expect(
        target.putIfAbsent("existing", Readable.from([Buffer.alloc(size)])),
      ).rejects.toThrow();
      expect(fake.objects.get("race/existing")?.body.toString()).toBe("keep");
    },
  );

  it("does not start another deletion batch after shutdown", async () => {
    const stop = new AbortController();
    fake.requests.length = 0;
    fake.server.once("request", (_req, res) => res.once("finish", () => stop.abort()));
    const keys = Array.from({ length: 1001 }, (_, index) => String(index));
    await expect(storage("drain/").delete(keys, stop.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(
      fake.requests.filter((request) => request.startsWith("POST bucket?delete")),
    ).toHaveLength(1);
  });

  it("keeps every object under the configured prefix", async () => {
    await storage("deployment-a/").put(
      "homes/x/1",
      (async function* () {
        yield Buffer.from("x");
      })(),
    );
    expect(fake.objects.has("deployment-a/homes/x/1")).toBe(true);
    const listed: string[] = [];
    for await (const object of storage("deployment-b/").list("homes/")) listed.push(object.key);
    expect(listed).toEqual([]);
  });

  it("uploads a small home in one request and a large one in parts", async () => {
    fake.requests.length = 0;
    await storage("requests/").put(
      "small",
      (async function* () {
        yield Buffer.alloc(1024);
      })(),
    );
    expect(fake.requests).toEqual(["PUT object"]);

    fake.requests.length = 0;
    await storage("requests/").put(
      "large",
      (async function* () {
        for (let index = 0; index < 33; index += 1) yield Buffer.alloc(1024 * 1024, index);
      })(),
    );
    expect(fake.requests).toEqual([
      "POST object?uploads",
      "PUT object?partNumber&uploadId",
      "PUT object?partNumber&uploadId",
      "PUT object?partNumber&uploadId",
      "POST object?uploadId",
    ]);
  });

  it("sends several parts of a large home at once and stores them in order", async () => {
    const sizes = [16, 16, 1];
    const body = (index: number) => Buffer.alloc(sizes[index]! * 1024 * 1024, index);
    fake.partsSending.hold = deferred();
    const uploaded = storage("parallel/").put(
      "home",
      (async function* () {
        for (const index of sizes.keys()) yield body(index);
      })(),
    );
    try {
      await vi.waitFor(() => expect(fake.partsSending.count).toBe(3), { timeout: 10_000 });
    } finally {
      fake.partsSending.hold.resolve();
      fake.partsSending.hold = undefined;
    }
    await uploaded;
    expect(
      fake.objects
        .get("parallel/home")!
        .body.equals(Buffer.concat(sizes.map((_, index) => body(index)))),
    ).toBe(true);
  });

  it("cancels stalled parts and discards the upload without replacing the saved home", async () => {
    const store = storage("drain/");
    const stop = new AbortController();
    const previous = Buffer.from("previous");
    await store.put(
      "home",
      (async function* () {
        yield previous;
      })(),
    );
    fake.requests.length = 0;
    fake.partsSending.hold = deferred();
    const result = store
      .put(
        "home",
        (async function* () {
          yield Buffer.alloc(17 * 1024 * 1024);
        })(),
        stop.signal,
      )
      .catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(fake.partsSending.count).toBe(2));
      stop.abort();
      await vi.waitFor(() => expect(fake.requests.at(-1)).toBe("DELETE object?uploadId"));
    } finally {
      fake.partsSending.hold.resolve();
      fake.partsSending.hold = undefined;
      await result;
    }
    expect(await result).toBe(stop.signal.reason);
    expect(fake.objects.get("drain/home")?.body).toEqual(previous);
  });

  it("aborts a multipart upload when the source fails", async () => {
    fake.requests.length = 0;
    await expect(
      storage("abort/").put(
        "broken",
        (async function* () {
          yield Buffer.alloc(40 * 1024 * 1024);
          throw new Error("source failed");
        })(),
      ),
    ).rejects.toThrow("source failed");
    expect(fake.requests.at(-1)).toBe("DELETE object?uploadId");
    expect([...fake.objects.keys()].some((key) => key.startsWith("abort/"))).toBe(false);
  });
});

describe("S3ObjectStorage failures", () => {
  it("closes the source when the upload cannot start", async () => {
    let closed = false;
    const missingBucket = new S3ObjectStorage({
      bucket: "missing-bucket",
      endpoint,
      region: "us-east-1",
      accessKeyId: "fake-access-key",
      secretAccessKey: "fake-secret-key",
      prefix: "",
      pathStyle: true,
    });
    await expect(
      missingBucket.put(
        "big",
        (async function* () {
          try {
            for (;;) yield Buffer.alloc(8 * 1024 * 1024);
          } finally {
            closed = true;
          }
        })(),
      ),
    ).rejects.toThrow();
    expect(closed).toBe(true);
  });
});

describe("S3ObjectStorage outages", () => {
  const upload = (bucket: string) =>
    storage("", bucket).put(
      "home",
      (async function* () {
        yield Buffer.from("x");
      })(),
    );

  it("answers a store that stays busy through the SDK's retries as an expected outage", async () => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      fake.requests.length = 0;
      const failure = await runCorrelatedJob({
        name: "computer.sleep",
        payload: {},
        run: () => upload("busy-bucket"),
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ObjectStorageUnavailableError);
      expect(failure).toMatchObject({ kind: "SERVICE_UNAVAILABLE", cause: { name: "SlowDown" } });
      expect(fake.requests.length).toBeGreaterThan(1);
      expect(sink.events.map(({ level, message }) => ({ level, message }))).toEqual([
        { level: "warn", message: "object storage unavailable" },
        { level: "error", message: "job.completed" },
      ]);
      expect(sink.events.at(-1)).toMatchObject({ "error.report": false });
    } finally {
      installLogger(previous);
    }
  });

  it("answers a deletion the store throttled object by object as an outage", async () => {
    await expect(storage("", "partly-busy-bucket").delete(["k"])).rejects.toBeInstanceOf(
      ObjectStorageUnavailableError,
    );
  });

  it("keeps a deletion with a refused object an ordinary failure", async () => {
    const failure = await storage("", "mixed-bucket")
      .delete(["a", "b"])
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(ObjectStorageUnavailableError);
  });

  it("leaves a request the store refuses as it was", async () => {
    const failure = await upload("missing-bucket").catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(ObjectStorageUnavailableError);
  });

  it("counts dropped connections and server errors as passing, and refusals as not", () => {
    const withCode = (code: string) => Object.assign(new Error("socket hang up"), { code });
    const withStatus = (name: string, httpStatusCode: number) =>
      Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });
    expect(isPassingStorageFailure(withCode("ECONNRESET"))).toBe(true);
    expect(isPassingStorageFailure(withStatus("BadGateway", 502))).toBe(true);
    expect(isPassingStorageFailure(withStatus("ServiceUnavailable", 503))).toBe(true);
    expect(isPassingStorageFailure(withStatus("TooManyRequests", 429))).toBe(true);
    expect(isPassingStorageFailure(withStatus("AccessDenied", 403))).toBe(false);
    expect(isPassingStorageFailure(withStatus("NoSuchKey", 404))).toBe(false);
    expect(isPassingStorageFailure(withCode("ENOENT"))).toBe(false);
    // A refused connection is as likely a wrong endpoint as an outage, so it stays reported.
    expect(isPassingStorageFailure(withCode("ECONNREFUSED"))).toBe(false);
  });
});

describe("S3ObjectStorage timeouts", () => {
  const IDLE_MS = 1000;
  const slow = createServer((req, res) => {
    req.resume();
    const key = new URL(req.url ?? "/", "http://fake").pathname.split("/").slice(2).join("/");
    if (!key) {
      // A listing whose headers and first bytes arrive, then nothing.
      res.writeHead(200, { "content-type": "application/xml" });
      res.write("<ListBucketResult><Name>slow-bucket</Name><Contents><Key>a</Key>");
      return;
    }
    if (key === "stalled") {
      res.writeHead(200, { "content-length": "1000" });
      res.write(Buffer.alloc(100));
      return;
    }
    if (key === "large" || key === "late-headers") {
      // The SDK arms its own socket timeout when headers take longer than 3 s.
      setTimeout(
        () => {
          res.writeHead(200, { "content-length": String(LARGE_BYTES) });
          res.end(Buffer.alloc(LARGE_BYTES, 1));
        },
        key === "large" ? 0 : 3_500,
      );
      return;
    }
    // Busy but healthy: a byte every 100 ms, longer than the idle limit in total.
    res.writeHead(200, { "content-length": "35" });
    let sent = 0;
    const tick = setInterval(() => {
      res.write("x");
      if (++sent === 35) {
        clearInterval(tick);
        res.end();
      }
    }, 100);
    res.on("close", () => clearInterval(tick));
  });
  const LARGE_BYTES = 8 * 1024 * 1024;
  let slowStorage: S3ObjectStorage;

  function slowClient(requestHandler: NonNullable<S3Sdk.S3ClientConfig["requestHandler"]>) {
    const client = new S3Client({
      region: "us-east-1",
      endpoint: `http://127.0.0.1:${(slow.address() as AddressInfo).port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: "fake-access-key", secretAccessKey: "fake-secret-key" },
      requestHandler,
    });
    return new S3ObjectStorage(
      {
        bucket: "slow-bucket",
        region: "us-east-1",
        accessKeyId: "fake-access-key",
        secretAccessKey: "fake-secret-key",
        prefix: "",
        pathStyle: true,
      },
      client,
    );
  }

  beforeAll(async () => {
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    // A short idle limit on the sockets; the SDK's own layer keeps the production value.
    slowStorage = slowClient({ ...objectStorageRequestHandler(IDLE_MS), socketTimeout: 60_000 });
  });

  afterAll(async () => {
    slow.closeAllConnections();
    await new Promise((resolve) => slow.close(resolve));
  });

  async function read(key: string, pauseMs = 0, from = slowStorage) {
    let bytes = 0;
    for await (const chunk of from.get(key)) {
      if (bytes === 0 && pauseMs) await new Promise((resolve) => setTimeout(resolve, pauseMs));
      bytes += chunk.length;
    }
    return bytes;
  }

  it("creates its client with sockets that give up when the store goes quiet", async () => {
    clientConfigs.length = 0;
    for await (const _ of storage(`timeouts-${++run}/`).list("")) {
      // Listing creates the client.
    }
    const [config] = clientConfigs as Array<{ requestHandler?: unknown }>;
    // The agents own every socket's inactivity limit; the SDK gets no timeout of its own.
    expect(config?.requestHandler).toEqual({
      httpAgent: expect.any(HttpAgent),
      httpsAgent: expect.any(HttpsAgent),
    });
  });

  it("fails a listing whose body stops after the headers", async () => {
    await expect(
      (async () => {
        for await (const _ of slowStorage.list("")) {
          // Never reached.
        }
      })(),
    ).rejects.toThrow();
  });

  it("cancels a stalled download after headers and the first chunk", async () => {
    const controller = new AbortController();
    const reader = slowStorage.get("stalled", controller.signal);
    expect((await reader.next()).done).toBe(false);
    const pending = reader.next();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("fails a read whose body stops after the headers", async () => {
    await expect(read("stalled")).rejects.toThrow();
  });

  it("keeps a read whose reader pauses longer than the idle limit", async () => {
    await expect(read("large", IDLE_MS * 2.5)).resolves.toBe(LARGE_BYTES);
  });

  it("keeps a read whose headers were slow and whose reader then pauses", async () => {
    // Headers after 3.5 s make the SDK arm a socket timeout of its own (here 6 s, armed for the
    // 3 s left); the idle limit is longer than the wait for headers and shorter than the pause.
    const late = slowClient({ ...objectStorageRequestHandler(4_000), socketTimeout: 6_000 });
    await expect(read("late-headers", 5_000, late)).resolves.toBe(LARGE_BYTES);
  }, 20_000);

  it("does not fail a request for waiting on a busy socket pool", async () => {
    // Fifty reads take every pooled socket for 3.5 s, over three idle periods; the next waits.
    const busy = Array.from({ length: 50 }, (_, index) => read(`busy-${index}`));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(read("queued")).resolves.toBe(35);
    await expect(Promise.all(busy)).resolves.toHaveLength(50);
  });
});

describe("MemoryObjectStorage", () => {
  objectStorageConformance(async () => new MemoryObjectStorage());
});

describe("objectStorageConfigFromEnv", () => {
  it("is off without a bucket", () => {
    expect(objectStorageConfigFromEnv({})).toBeUndefined();
  });

  it("requires its own credentials", () => {
    expect(() =>
      objectStorageConfigFromEnv({ OBJECT_STORAGE_BUCKET: "b", AWS_ACCESS_KEY_ID: "x" }),
    ).toThrow(/OBJECT_STORAGE_ACCESS_KEY_ID/);
  });

  it("signs with the named role, not credentials found in the environment", async () => {
    const directory = await mkdtemp(join(tmpdir(), "s3-role-"));
    const calls: { headers: IncomingHttpHeaders; body: string }[] = [];
    // Answers the token exchange (POST /) and then the listing.
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      calls.push({ headers: req.headers, body });
      res.end(
        req.method === "POST"
          ? `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>temporary-id</AccessKeyId><SecretAccessKey>temporary-secret</SecretAccessKey><SessionToken>temporary-session</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`
          : "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
      );
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const tokenFile = join(directory, "token");
      await writeFile(tokenFile, "platform-token");
      vi.stubEnv("AWS_ENDPOINT_URL_STS", address);
      vi.stubEnv("AWS_ACCESS_KEY_ID", "someone-else");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "someone-else");
      vi.stubEnv("AWS_ROLE_ARN", "arn:aws:iam::123456789012:role/someone-else");
      const env = {
        OBJECT_STORAGE_BUCKET: "homes",
        OBJECT_STORAGE_ENDPOINT: address,
        OBJECT_STORAGE_PATH_STYLE: "true",
        OBJECT_STORAGE_AUTH: "federated-identity",
        OBJECT_STORAGE_CLIENT_ID: "arn:aws:iam::123456789012:role/storage",
        OBJECT_STORAGE_FEDERATED_TOKEN_FILE: tokenFile,
      };
      const store = new S3ObjectStorage(objectStorageConfigFromEnv(env)!);
      for await (const _ of store.list("")) void _;
      for await (const _ of store.list("")) void _;

      // One exchange serves both listings.
      expect(calls).toHaveLength(3);
      const exchange = new URLSearchParams(calls[0]!.body);
      expect(exchange.get("RoleArn")).toBe(env.OBJECT_STORAGE_CLIENT_ID);
      expect(exchange.get("WebIdentityToken")).toBe("platform-token");
      expect(calls[1]!.headers.authorization).toContain("Credential=temporary-id/");
      expect(calls[1]!.headers["x-amz-security-token"]).toBe("temporary-session");
    } finally {
      vi.unstubAllEnvs();
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reads a generic S3-compatible connection", () => {
    expect(
      objectStorageConfigFromEnv({
        OBJECT_STORAGE_BUCKET: "homes",
        OBJECT_STORAGE_ENDPOINT: "https://storage.example.invalid",
        OBJECT_STORAGE_ACCESS_KEY_ID: "id",
        OBJECT_STORAGE_SECRET_ACCESS_KEY: "secret",
        OBJECT_STORAGE_PREFIX: "/rakazo/",
        OBJECT_STORAGE_PATH_STYLE: "true",
      }),
    ).toEqual({
      bucket: "homes",
      endpoint: "https://storage.example.invalid",
      region: "us-east-1",
      accessKeyId: "id",
      secretAccessKey: "secret",
      prefix: "rakazo/",
      pathStyle: true,
    });
  });

  it("rejects malformed settings", () => {
    const base = {
      OBJECT_STORAGE_BUCKET: "b",
      OBJECT_STORAGE_ACCESS_KEY_ID: "id",
      OBJECT_STORAGE_SECRET_ACCESS_KEY: "secret",
    };
    expect(() =>
      objectStorageConfigFromEnv({ ...base, OBJECT_STORAGE_ENDPOINT: "storage.example.invalid" }),
    ).toThrow(/http/);
    expect(() => objectStorageConfigFromEnv({ ...base, OBJECT_STORAGE_PATH_STYLE: "yes" })).toThrow(
      /PATH_STYLE/,
    );
  });

  it("retries S3 client initialization after an initial connect failure", async () => {
    let reads = 0;
    const config = {
      bucket: "homes",
      endpoint: "http://127.0.0.1:9",
      accessKeyId: "id",
      secretAccessKey: "secret",
      prefix: "",
      pathStyle: true,
      get region() {
        reads += 1;
        if (reads === 1) throw new Error("transient config failure");
        return "us-east-1";
      },
    };
    const store = new S3ObjectStorage(config);
    await expect(store.delete([])).rejects.toThrow("transient config failure");
    await expect(store.delete([])).resolves.toBeUndefined();
    expect(reads).toBe(2);
  });
});
