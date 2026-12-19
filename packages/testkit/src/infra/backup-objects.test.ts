import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const scriptPath = path.join(repoRoot, "scripts/s3-objects.mjs");
const accessKey = "testaccesskey1";
const secretKey = "testsecretkey-not-real-1";
const bucket = "rakazo-test";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

describe("object storage backup and restore (s3-objects.mjs)", () => {
  const store = new Map<string, Buffer>();
  let server: http.Server;
  let endpoint = "";
  let root = "";
  let forceAuthFail = false;

  const objects: Record<string, Buffer> = {
    "artifacts/space-1/one.txt": Buffer.from("first invented object"),
    "homes/bot a/nested dir/ünï & co.bin": Buffer.from(
      Array.from({ length: 120_000 }, (_, i) => (i * 7) % 251),
    ),
    "empty-file": Buffer.alloc(0),
    "folder-marker/": Buffer.alloc(0),
  };

  function s3Env(overrides: Record<string, string> = {}): Record<string, string> {
    return {
      RAKAZO_S3_ENDPOINT: endpoint,
      RAKAZO_S3_BUCKET: bucket,
      RAKAZO_S3_ACCESS_KEY_ID: accessKey,
      RAKAZO_S3_SECRET_ACCESS_KEY: secretKey,
      RAKAZO_S3_FORCE_PATH_STYLE: "true",
      ...overrides,
    };
  }

  function runScript(
    args: string[],
    env: Record<string, string> = {},
  ): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [scriptPath, ...args],
        {
          cwd: root,
          env: { PATH: process.env.PATH ?? "", ...env },
          encoding: "utf8",
          timeout: 30_000,
        },
        (error, stdout, stderr) => {
          const code = error && typeof error.code === "number" ? error.code : error ? 1 : 0;
          resolve({ status: code, stdout, stderr });
        },
      );
    });
  }

  beforeAll(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "rakazo-s3-objects-"));
    server = http.createServer(async (req, res) => {
      const auth = req.headers.authorization ?? "";
      if (forceAuthFail || !auth.includes(`Credential=${accessKey}/`)) {
        res.statusCode = 403;
        res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const prefixPath = `/${bucket}`;
      if (!url.pathname.startsWith(prefixPath)) {
        res.statusCode = 404;
        res.end("<Error><Code>NoSuchBucket</Code></Error>");
        return;
      }
      const rawKey = url.pathname.slice(prefixPath.length).replace(/^\//, "");
      const key = rawKey
        ? rawKey
            .split("/")
            .map((part) => decodeURIComponent(part))
            .join("/")
        : "";

      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const allKeys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
        // Paginate 2 keys per page to exercise continuation tokens.
        const pageSize = 2;
        const start = Number(url.searchParams.get("continuation-token") ?? "0");
        const slice = allKeys.slice(start, start + pageSize);
        const next = start + pageSize < allKeys.length ? String(start + pageSize) : "";
        const contents = slice
          .map((k) => {
            const body = store.get(k) ?? Buffer.alloc(0);
            const etag = createHash("md5").update(body).digest("hex");
            return `<Contents><Key>${escapeXml(k)}</Key><Size>${body.length}</Size><ETag>"${etag}"</ETag></Contents>`;
          })
          .join("");
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${next ? "true" : "false"}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}${contents}</ListBucketResult>`;
        res.statusCode = 200;
        res.setHeader("content-type", "application/xml");
        res.end(xml);
        return;
      }

      if (req.method === "GET" && key) {
        const body = store.get(key);
        if (!body) {
          res.statusCode = 404;
          res.end("<Error><Code>NoSuchKey</Code></Error>");
          return;
        }
        res.statusCode = 200;
        res.end(body);
        return;
      }

      if (req.method === "PUT" && key) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        store.set(key, Buffer.concat(chunks));
        res.statusCode = 200;
        res.end();
        return;
      }

      res.statusCode = 400;
      res.end("<Error><Code>InvalidRequest</Code></Error>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    endpoint = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (root) rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    store.clear();
    forceAuthFail = false;
  });

  it("backs up paginated objects (including unicode, empty, and folder markers) and restores them after wipe", async () => {
    for (const [key, body] of Object.entries(objects)) store.set(key, body);
    const out = path.join(root, "backup-one");
    mkdirSync(out, { recursive: true });

    const backed = await runScript(["backup", out], s3Env());
    expect(backed.status, backed.stderr).toBe(0);

    const manifest = JSON.parse(readFileSync(path.join(out, "objects.manifest.json"), "utf8"));
    expect(manifest.count).toBe(Object.keys(objects).length);
    expect(manifest.objects.map((o: { key: string }) => o.key).sort()).toEqual(
      Object.keys(objects).sort(),
    );
    for (const entry of manifest.objects) {
      expect(entry.size).toBe(objects[entry.key]?.length);
    }
    const nestedKey = "homes/bot a/nested dir/ünï & co.bin";
    const expectedNested = objects[nestedKey];
    if (!expectedNested) throw new Error("missing fixture");
    expect(readFileSync(path.join(out, `objects/${nestedKey}`)).equals(expectedNested)).toBe(true);
    expect(existsSync(path.join(out, "objects/folder-marker"))).toBe(true);

    // Credentials and endpoint never reach stdout, stderr, or the manifest.
    for (const text of [backed.stdout, backed.stderr, JSON.stringify(manifest)]) {
      expect(text).not.toContain(secretKey);
      expect(text).not.toContain(accessKey);
      expect(text).not.toContain(endpoint);
    }

    // Wipe bucket and restore.
    store.clear();
    expect(store.size).toBe(0);

    const restored = await runScript(["restore", out], s3Env());
    expect(restored.status, restored.stderr).toBe(0);
    expect(restored.stdout).toContain(`Restored ${Object.keys(objects).length} objects`);
    for (const [key, body] of Object.entries(objects)) {
      const actual = store.get(key);
      expect(actual, key).toBeDefined();
      expect(actual?.equals(body), key).toBe(true);
    }
  });

  it("reads RAKAZO_S3_* from --dotenv when unset in environment", async () => {
    store.set("a/b.txt", Buffer.from("from dotenv"));
    const dotenvPath = path.join(root, "s3.env");
    writeFileSync(
      dotenvPath,
      `${Object.entries(s3Env())
        .map(([k, v]) => `${k}=${v}`)
        .join("\n")}\n`,
    );
    const out = path.join(root, "backup-dotenv");
    mkdirSync(out, { recursive: true });
    const backed = await runScript(["backup", out, "--dotenv", dotenvPath]);
    expect(backed.status, backed.stderr).toBe(0);
    expect(readFileSync(path.join(out, "objects/a/b.txt"), "utf8")).toBe("from dotenv");
  });

  it("skips cleanly when no object storage is configured", async () => {
    const out = path.join(root, "backup-none");
    mkdirSync(out, { recursive: true });
    const backed = await runScript(["backup", out]);
    expect(backed.status, backed.stderr).toBe(0);
    expect(backed.stdout).toContain("No object storage configured");
    expect(existsSync(path.join(out, "objects.manifest.json"))).toBe(false);

    const restored = await runScript(["restore", out]);
    expect(restored.status, restored.stderr).toBe(0);
  });

  it("refuses to restore a backup that has objects when storage is not configured", async () => {
    store.set("one.txt", Buffer.from("hello"));
    const out = path.join(root, "backup-needs-s3");
    mkdirSync(out, { recursive: true });
    expect((await runScript(["backup", out], s3Env())).status).toBe(0);

    const result = await runScript(["restore", out]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no object storage is configured");
  });

  it("fails on unreachable endpoint, auth failure, and partial config without leaking secrets", async () => {
    const out = path.join(root, "backup-fail");
    mkdirSync(out, { recursive: true });

    const unreachable = await runScript(
      ["backup", out],
      s3Env({ RAKAZO_S3_ENDPOINT: "http://127.0.0.1:1" }),
    );
    expect(unreachable.status).not.toBe(0);
    expect(unreachable.stderr).not.toContain(secretKey);

    forceAuthFail = true;
    const badAuth = await runScript(["backup", out], s3Env());
    expect(badAuth.status).not.toBe(0);
    expect(badAuth.stderr).toContain("403");
    expect(badAuth.stderr).not.toContain(secretKey);

    forceAuthFail = false;
    const partialEnv = s3Env();
    delete partialEnv.RAKAZO_S3_BUCKET;
    const partial = await runScript(["backup", out], partialEnv);
    expect(partial.status).not.toBe(0);
    expect(partial.stderr).toContain("RAKAZO_S3_BUCKET is required");
  });
});
