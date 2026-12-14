import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createLogger, createTestSink, installLogger } from "@autobots/logging";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderPairing } from "./external-credentials.js";
import {
  CredentialProviderError,
  callCredentialProvider,
  canonicalProviderOrigin,
  canonicalRequest,
  credentialProviderOriginsFor,
  decodeBase64Url,
  openProviderPayload,
  providerPairingString,
  providerRequestKey,
  providerResponseKey,
  sealProviderPayload,
  signProviderRequest,
  signProviderResponse,
} from "./external-credentials.js";

type Vectors = {
  masterKeyHex: string;
  masterKeyB64url: string;
  requestKeyHex: string;
  responseKeyHex: string;
  connectionId: string;
  userId: string;
  pairingString: string;
  requests: Array<{
    method: string;
    path: string;
    ts: string;
    nonce: string;
    body: string;
    bodySha256: string;
    canonical: string;
    sig: string;
  }>;
  responses: Array<{
    requestNonce: string;
    status: number;
    body: string;
    canonical: string;
    sig: string;
  }>;
  encryption: Array<{
    kind: "catalog" | "fill" | "code";
    connectionId: string;
    itemId: string;
    origin: string;
    nonce: string;
    iv: string;
    plaintext: string;
    payload: string;
  }>;
};

// Made with node:crypto alone from the protocol in docs/external-credentials.md: a provider and
// this client must both agree with them byte for byte.
const vectors = JSON.parse(
  readFileSync(new URL("./ecp1-vectors.json", import.meta.url), "utf8"),
) as Vectors;
const key = Buffer.from(vectors.masterKeyHex, "hex");

describe("credential provider protocol vectors", () => {
  it("derives the request and response keys", () => {
    expect(providerRequestKey(key).toString("hex")).toBe(vectors.requestKeyHex);
    expect(providerResponseKey(key).toString("hex")).toBe(vectors.responseKeyHex);
    expect(decodeBase64Url(vectors.masterKeyB64url)?.toString("hex")).toBe(vectors.masterKeyHex);
  });

  it("writes the pairing string", () => {
    expect(
      providerPairingString({
        connectionId: vectors.connectionId,
        userId: vectors.userId,
        key,
      }),
    ).toBe(vectors.pairingString);
  });

  it("signs every request", () => {
    for (const request of vectors.requests) {
      const canonical = canonicalRequest(
        request.method,
        request.path,
        request.ts,
        request.nonce,
        request.body,
      );
      expect(canonical).toBe(request.canonical);
      expect(signProviderRequest(key, canonical)).toBe(request.sig);
    }
  });

  it("verifies every response signature", () => {
    for (const response of vectors.responses) {
      expect(signProviderResponse(key, response.requestNonce, response.status, response.body)).toBe(
        response.sig,
      );
    }
  });

  it("seals and opens every payload", () => {
    for (const vector of vectors.encryption) {
      const scope = {
        kind: vector.kind,
        connectionId: vector.connectionId,
        itemId: vector.itemId,
        origin: vector.origin,
        nonce: vector.nonce,
      };
      expect(sealProviderPayload(key, scope, vector.plaintext, Buffer.from(vector.iv, "hex"))).toBe(
        vector.payload,
      );
      expect(openProviderPayload(key, scope, vector.payload)).toBe(vector.plaintext);
      // The payload is bound to its scope: another item, site, kind or nonce cannot open it.
      for (const other of [
        { ...scope, itemId: "x".repeat(26) },
        { ...scope, origin: "https://other.example.test" },
        { ...scope, kind: vector.kind === "fill" ? ("catalog" as const) : ("fill" as const) },
        { ...scope, nonce: "AAAAAAAAAAAAAAAAAAAAAA" },
      ]) {
        expect(() => openProviderPayload(key, other, vector.payload)).toThrow();
      }
    }
  });

  it("refuses non-canonical base64url", () => {
    expect(decodeBase64Url("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=")).toBeUndefined();
    expect(decodeBase64Url("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh9")).toBeUndefined();
  });
});

describe("credential provider allowlist", () => {
  it("binds origins to the people it names", () => {
    const value =
      "http://127.0.0.1:8080@user_a+user_b, https://shared.example.test  http://bad.example/path";
    expect(credentialProviderOriginsFor("user_a", value)).toEqual([
      "http://127.0.0.1:8080",
      "https://shared.example.test",
    ]);
    expect(credentialProviderOriginsFor("user_c", value)).toEqual(["https://shared.example.test"]);
    expect(credentialProviderOriginsFor("user_a", "")).toEqual([]);
    expect(credentialProviderOriginsFor("user_a", undefined)).toEqual([]);
  });

  it("keeps only plain origins", () => {
    expect(canonicalProviderOrigin("HTTP://Host.Example:80/")).toBe("http://host.example");
    for (const bad of [
      "ftp://host.example",
      "https://user:pass@example.test",
      "https://host.example/v1",
      "https://host.example/?a=1",
      "not a url",
    ])
      expect(canonicalProviderOrigin(bad)).toBeUndefined();
  });
});

type Answer = (
  request: { nonce: string; body: string; headers: IncomingMessage["headers"] },
  response: ServerResponse,
) => void;

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of servers.splice(0)) await close();
});

async function fakeProvider(answer: Answer): Promise<ProviderPairing> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () =>
      answer(
        {
          nonce: String(request.headers["x-ecp-nonce"]),
          body: Buffer.concat(chunks).toString("utf8"),
          headers: request.headers,
        },
        response,
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(() => new Promise((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return {
    connectionId: "conn_test",
    userId: "user_test",
    origin: `http://127.0.0.1:${port}`,
    key: Buffer.alloc(32, 7),
  };
}

function signed(
  pairing: ProviderPairing,
  nonce: string,
  status: number,
  body: string,
  response: ServerResponse,
) {
  response.writeHead(status, {
    "content-type": "application/json",
    "x-ecp-sig": signProviderResponse(pairing.key, nonce, status, body),
  });
  response.end(body);
}

function okBody(pairing: ProviderPairing, nonce: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    connectionId: pairing.connectionId,
    nonce,
    status: "ok",
    userId: pairing.userId,
    v: 1,
    ...extra,
  });
}

describe("credential provider client", () => {
  it("signs its request and opens a verified answer", async () => {
    let pairing!: ProviderPairing;
    let seen: { headers: IncomingMessage["headers"]; body: string } | undefined;
    pairing = await fakeProvider(({ nonce, body, headers }, response) => {
      seen = { headers, body };
      const payload = sealProviderPayload(
        pairing.key,
        {
          kind: "fill",
          connectionId: pairing.connectionId,
          itemId: "a".repeat(26),
          origin: "https://site.example.test",
          nonce,
        },
        '{"ok":1}',
      );
      signed(pairing, nonce, 200, okBody(pairing, nonce, { payload }), response);
    });
    const body = '{"x":1}';
    const opened = await callCredentialProvider(pairing, {
      method: "POST",
      path: "/v1/fill",
      body,
      payload: { kind: "fill", itemId: "a".repeat(26), origin: "https://site.example.test" },
    });
    expect(opened).toBe('{"ok":1}');
    const headers = seen!.headers;
    expect(seen!.body).toBe(body);
    expect(headers["x-ecp-connection"]).toBe("conn_test");
    expect(headers["x-ecp-sig"]).toBe(
      signProviderRequest(
        pairing.key,
        canonicalRequest(
          "POST",
          "/v1/fill",
          String(headers["x-ecp-ts"]),
          String(headers["x-ecp-nonce"]),
          body,
        ),
      ),
    );
  });

  const refusals: Array<[string, (pairing: ProviderPairing) => Answer]> = [
    [
      "a 403",
      (pairing) =>
        ({ nonce }, response) =>
          signed(pairing, nonce, 403, "{}", response),
    ],
    [
      "an unsigned 200",
      (pairing) =>
        ({ nonce }, response) => {
          response.writeHead(200);
          response.end(okBody(pairing, nonce));
        },
    ],
    [
      "another connection's answer",
      (pairing) =>
        ({ nonce }, response) =>
          signed(pairing, nonce, 200, okBody(pairing, nonce, { connectionId: "other" }), response),
    ],
    [
      "another user's answer",
      (pairing) =>
        ({ nonce }, response) =>
          signed(pairing, nonce, 200, okBody(pairing, nonce, { userId: "other" }), response),
    ],
    [
      "a replayed nonce",
      (pairing) =>
        ({ nonce }, response) =>
          signed(pairing, nonce, 200, okBody(pairing, "AAAAAAAAAAAAAAAAAAAAAA"), response),
    ],
    [
      "a signature over another body",
      (pairing) =>
        ({ nonce }, response) => {
          response.writeHead(200, {
            "x-ecp-sig": signProviderResponse(pairing.key, nonce, 200, okBody(pairing, nonce)),
          });
          response.end(okBody(pairing, nonce, { extra: 1 }));
        },
    ],
    [
      "an impostor key",
      (pairing) =>
        ({ nonce }, response) =>
          signed(
            { ...pairing, key: Buffer.alloc(32, 9) },
            nonce,
            200,
            okBody(pairing, nonce),
            response,
          ),
    ],
    [
      "a redirect",
      () => (_request, response) => {
        response.writeHead(302, { location: "http://127.0.0.1:1/v1/fill" });
        response.end();
      },
    ],
    [
      "an answer over 64 KB",
      (pairing) =>
        ({ nonce }, response) =>
          signed(
            pairing,
            nonce,
            200,
            okBody(pairing, nonce, { pad: "x".repeat(70_000) }),
            response,
          ),
    ],
    [
      "a payload for another item",
      (pairing) =>
        ({ nonce }, response) => {
          const payload = sealProviderPayload(
            pairing.key,
            {
              kind: "fill",
              connectionId: pairing.connectionId,
              itemId: "b".repeat(26),
              origin: "https://site.example.test",
              nonce,
            },
            "{}",
          );
          signed(pairing, nonce, 200, okBody(pairing, nonce, { payload }), response);
        },
    ],
  ];
  for (const [label, answer] of refusals) {
    it(`fails closed on ${label}`, async () => {
      let pairing!: ProviderPairing;
      pairing = await fakeProvider((request, response) => answer(pairing)(request, response));
      await expect(
        callCredentialProvider(pairing, {
          method: "POST",
          path: "/v1/fill",
          body: "{}",
          payload: { kind: "fill", itemId: "a".repeat(26), origin: "https://site.example.test" },
        }),
      ).rejects.toBeInstanceOf(CredentialProviderError);
    });
  }

  it("logs a 200 that fails its checks as invalid, not as an answer", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "autobots-worker", sinks: [sink] }));
    let pairing!: ProviderPairing;
    pairing = await fakeProvider(({ nonce }, response) =>
      signed(
        { ...pairing, key: Buffer.alloc(32, 9) },
        nonce,
        200,
        okBody(pairing, nonce),
        response,
      ),
    );
    await expect(
      callCredentialProvider(pairing, { method: "GET", path: "/v1/health" }),
    ).rejects.toBeInstanceOf(CredentialProviderError);
    expect(JSON.stringify(sink.events)).toContain('"outcome":"invalid"');
  });

  it("fails closed when nothing listens", async () => {
    await expect(
      callCredentialProvider(
        { connectionId: "c", userId: "u", origin: "http://127.0.0.1:1", key: Buffer.alloc(32) },
        { method: "GET", path: "/v1/health" },
      ),
    ).rejects.toBeInstanceOf(CredentialProviderError);
  });
});
