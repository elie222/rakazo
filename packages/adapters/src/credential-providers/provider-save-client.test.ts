import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  canonicalRequest,
  openProviderPayload,
  sealProviderPayload,
  signProviderRequest,
  signProviderResponse,
} from "./external-credentials.js";
import type { ProviderSaveRequest } from "./provider-save-client.js";
import {
  encodeSaveRequest,
  openSaveRequest,
  providerSaveRequestKey,
  providerSaveStatus,
  providerSaves,
  requestProviderSave,
  saveRequestAad,
  sealSaveRequest,
} from "./provider-save-client.js";

type Vectors = {
  masterKeyHex: string;
  connectionId: string;
  userId: string;
  sealedRequest: {
    nonce: string;
    ts: string;
    requestId: string;
    iv: string;
    plaintext: string;
    keyHex: string;
    aad: string;
    payload: string;
  };
  requests: Array<{
    method: "GET" | "POST";
    path: string;
    ts: string;
    nonce: string;
    body: string;
    canonical: string;
    sig: string;
  }>;
  payloads: Array<{
    nonce: string;
    requestId: string;
    iv: string;
    plaintext: string;
    payload: string;
  }>;
  responses: Array<{ requestNonce: string; status: number; body: string; sig: string }>;
};

// Made with node:crypto alone from the protocol in docs/external-credentials.md, with the key and
// ids of ecp1-vectors.json: a provider and this client must both agree with them byte for byte.
const vectors = JSON.parse(
  readFileSync(new URL("./ecp1-save-vectors.json", import.meta.url), "utf8"),
) as Vectors;
const key = Buffer.from(vectors.masterKeyHex, "hex");
const sealed = vectors.sealedRequest;
const pairing = {
  connectionId: vectors.connectionId,
  userId: vectors.userId,
  origin: "http://gateway.example.test",
  key,
};
const requestScope = {
  connectionId: vectors.connectionId,
  ts: sealed.ts,
  nonce: sealed.nonce,
  requestId: sealed.requestId,
};

describe("save protocol vectors", () => {
  it("seals the request with the request-side key", () => {
    expect(providerSaveRequestKey(key, sealed.nonce).toString("hex")).toBe(sealed.keyHex);
    expect(saveRequestAad(requestScope)).toBe(sealed.aad);
    expect(
      sealSaveRequest(key, requestScope, sealed.plaintext, Buffer.from(sealed.iv, "hex")),
    ).toBe(sealed.payload);
    expect(openSaveRequest(key, requestScope, sealed.payload)).toBe(sealed.plaintext);
  });

  it("binds the sealed request to its timestamp, nonce and id", () => {
    for (const other of [
      { ...requestScope, ts: "1793970100001" },
      { ...requestScope, requestId: "AAAAAAAAAAAAAAAAAAAAAA" },
      { ...requestScope, connectionId: "conn_02" },
    ])
      expect(() => openSaveRequest(key, other, sealed.payload)).toThrow();
  });

  it("writes the plaintext with sorted keys, so a resend is the same bytes", () => {
    const { bot, fields, origin, otp, title }: ProviderSaveRequest = JSON.parse(sealed.plaintext);
    expect(encodeSaveRequest({ title, otp, origin, fields, bot })).toBe(sealed.plaintext);
  });

  it("signs the probe, save and status requests", () => {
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

  it("opens the probe and status payloads, with the request id in the item slot", () => {
    for (const vector of vectors.payloads) {
      const scope = {
        kind: "save" as const,
        connectionId: vectors.connectionId,
        itemId: vector.requestId,
        origin: "",
        nonce: vector.nonce,
      };
      expect(sealProviderPayload(key, scope, vector.plaintext, Buffer.from(vector.iv, "hex"))).toBe(
        vector.payload,
      );
      expect(openProviderPayload(key, scope, vector.payload)).toBe(vector.plaintext);
    }
  });

  it("verifies the signed answers", () => {
    for (const response of vectors.responses)
      expect(signProviderResponse(key, response.requestNonce, response.status, response.body)).toBe(
        response.sig,
      );
  });
});

/** A provider answering one request: checks it as a provider would, then answers. */
function gateway(
  answer: (request: { path: string; requestId: string; save?: string }) => {
    status: number;
    plaintext?: string;
  },
): typeof fetch {
  return async (url, init) => {
    const headers = new Headers(init?.headers);
    const path = new URL(String(url)).pathname;
    const body = typeof init?.body === "string" ? init.body : "";
    const nonce = headers.get("x-ecp-nonce") ?? "";
    const ts = headers.get("x-ecp-ts") ?? "";
    expect(init?.redirect).toBe("error");
    expect(headers.get("x-ecp-sig")).toBe(
      signProviderRequest(key, canonicalRequest(init?.method ?? "GET", path, ts, nonce, body)),
    );
    let requestId = path.startsWith("/v1/save/") ? path.slice("/v1/save/".length) : "";
    let save: string | undefined;
    if (body) {
      const sent: { payload: string; requestId: string; userId: string } = JSON.parse(body);
      expect(sent.userId).toBe(pairing.userId);
      requestId = sent.requestId;
      save = openSaveRequest(
        key,
        { connectionId: pairing.connectionId, ts, nonce, requestId },
        sent.payload,
      );
    }
    const reply = answer({ path, requestId, save });
    const replyBody =
      reply.status === 200
        ? JSON.stringify({
            connectionId: pairing.connectionId,
            nonce,
            payload: sealProviderPayload(
              key,
              {
                kind: "save",
                connectionId: pairing.connectionId,
                itemId: requestId,
                origin: "",
                nonce,
              },
              reply.plaintext ?? "",
            ),
            status: "ok",
            userId: pairing.userId,
            v: 1,
          })
        : '{"error":"not_found"}';
    return new Response(replyBody, {
      status: reply.status,
      headers: { "x-ecp-sig": signProviderResponse(key, nonce, reply.status, replyBody) },
    });
  };
}

const request: ProviderSaveRequest = {
  bot: "*",
  fields: [
    { label: "username", value: "alex@example.test", hidden: false },
    { label: "password", value: "CANARY-client-0001", hidden: true },
  ],
  origin: "https://site.example.test",
  title: "Example site",
};
const pending = (requestId: string) =>
  JSON.stringify({ expiresAt: 1_900_000_000_000, requestId, saveId: "ab3k7qzp", state: "pending" });

describe("save client", () => {
  it("sends the sealed save and reads its pending status", async () => {
    let seen: string | undefined;
    const status = await requestProviderSave(pairing, "req_1", request, {
      fetch: gateway(({ requestId, save }) => {
        seen = save;
        return { status: 200, plaintext: pending(requestId) };
      }),
    });
    expect(seen).toBe(encodeSaveRequest(request));
    expect(status).toEqual({
      expiresAt: 1_900_000_000_000,
      requestId: "req_1",
      saveId: "ab3k7qzp",
      state: "pending",
    });
  });

  it("reads a saved status with its item", async () => {
    const saved = {
      code: true,
      fields: [
        { hidden: false, label: "username" },
        { hidden: true, label: "password" },
      ],
      itemId: "item0000000000000000000002",
      requestId: "req_1",
      saveId: "ab3k7qzp",
      state: "saved",
    };
    const status = await providerSaveStatus(pairing, "req_1", {
      fetch: gateway(({ path }) => {
        expect(path).toBe("/v1/save/req_1");
        return { status: 200, plaintext: JSON.stringify(saved) };
      }),
    });
    expect(status).toEqual(saved);
  });

  it("refuses a status for another request, or a saved one without its item", async () => {
    for (const plaintext of [
      pending("req_other"),
      JSON.stringify({ requestId: "req_1", saveId: "ab3k7qzp", state: "saved" }),
    ])
      await expect(
        providerSaveStatus(pairing, "req_1", {
          fetch: gateway(() => ({ status: 200, plaintext })),
        }),
      ).rejects.toMatchObject({ reason: "invalid" });
  });

  it("refuses an expiry past the last time a date can hold", async () => {
    const plaintext = JSON.stringify({
      expiresAt: Number.MAX_SAFE_INTEGER,
      requestId: "req_1",
      saveId: "ab3k7qzp",
      state: "pending",
    });
    await expect(
      providerSaveStatus(pairing, "req_1", { fetch: gateway(() => ({ status: 200, plaintext })) }),
    ).rejects.toMatchObject({ reason: "invalid" });
  });

  it("keeps the status of a refused save", async () => {
    await expect(
      requestProviderSave(pairing, "req_1", request, { fetch: gateway(() => ({ status: 429 })) }),
    ).rejects.toMatchObject({ status: 429 });
  });

  it("tells a provider that saves from one that does not", async () => {
    const probe = JSON.stringify({ maxPending: 5, ttlMs: 900_000, v: 1 });
    expect(
      await providerSaves(pairing, { fetch: gateway(() => ({ status: 200, plaintext: probe })) }),
    ).toBe(true);
    expect(await providerSaves(pairing, { fetch: gateway(() => ({ status: 404 })) })).toBe(false);
  });
});
