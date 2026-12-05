import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  canonicalRequest,
  sealProviderPayload,
  signProviderRequest,
  signProviderResponse,
} from "./external-credentials.js";
import type { ProviderSaveRequest } from "./provider-save-client.js";
import { openSaveRequest } from "./provider-save-client.js";

// What apps' tests of provider saves need, exported as @rakazo/adapters/credential-provider-test-support.
export { providerDatabase } from "./external-login-use.test-support.js";

// An offline provider that takes saves and lists what was saved in its catalog, so the client, the
// stored rows and the vault mirror run their real code. The test plays the provider's owner: it
// approves, rejects or expires what was sent.

type Save = {
  requestId: string;
  saveId: string;
  plaintext: string;
  state: "pending" | "saved" | "rejected" | "expired";
  expiresAt: number;
  itemId?: string;
};

const base32 = (bytes: number) =>
  [...randomBytes(bytes)].map((byte) => "abcdefghijklmnopqrstuvwxyz234567"[byte % 32]).join("");

export async function fakeSaveGateway(input: {
  key: Buffer;
  connectionId: string;
  userId: string;
}) {
  const saves = new Map<string, Save>();
  const control = {
    saving: true,
    /** Answer every save call with this signed status instead. */
    refuse: undefined as undefined | number,
    /** Save calls fail as from a provider that is down. */
    down: false,
    /** New saves are approved as they arrive, as by a provider that asks no one. */
    approveOnArrival: false,
    requests: [] as string[],
    saves,
    sent: (requestId: string): ProviderSaveRequest | null =>
      JSON.parse(saves.get(requestId)?.plaintext ?? "null"),
    approve(requestId: string) {
      const save = saves.get(requestId);
      if (save?.state !== "pending") throw new Error("not pending");
      save.state = "saved";
      save.itemId = base32(26);
    },
    end(requestId: string, state: "rejected" | "expired") {
      const save = saves.get(requestId);
      if (save) save.state = state;
    },
    forget(requestId: string) {
      saves.delete(requestId);
    },
  };

  function statusOf(save: Save) {
    const sent: ProviderSaveRequest = JSON.parse(save.plaintext);
    return JSON.stringify({
      ...(save.state === "saved"
        ? {
            ...(sent.otp ? { code: true } : {}),
            fields: sent.fields.map(({ hidden, label }) => ({ hidden, label })),
          }
        : {}),
      ...(save.state === "pending" ? { expiresAt: save.expiresAt } : {}),
      ...(save.itemId ? { itemId: save.itemId } : {}),
      requestId: save.requestId,
      saveId: save.saveId,
      state: save.state,
    });
  }

  function catalog() {
    return JSON.stringify({
      items: [...saves.values()]
        .filter((save) => save.state === "saved")
        .map((save) => {
          const sent: ProviderSaveRequest = JSON.parse(save.plaintext);
          return {
            id: save.itemId,
            title: sent.title,
            urls: [sent.origin],
            fields: sent.fields.map(({ hidden, label }) => ({ hidden, label })),
            revision: 1,
            ...(sent.otp ? { code: true } : {}),
          };
        }),
    });
  }

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const nonce = String(request.headers["x-ecp-nonce"] ?? "");
      const ts = String(request.headers["x-ecp-ts"] ?? "");
      const path = request.url ?? "";
      control.requests.push(`${request.method} ${path}`);
      if (
        request.headers["x-ecp-connection"] !== input.connectionId ||
        request.headers["x-ecp-sig"] !==
          signProviderRequest(
            input.key,
            canonicalRequest(request.method ?? "", path, ts, nonce, body),
          )
      ) {
        response.writeHead(401);
        response.end('{"error":"unauthorized"}');
        return;
      }
      const reply = (status: number, text: string) => {
        response.writeHead(status, {
          "content-type": "application/json",
          "x-ecp-sig": signProviderResponse(input.key, nonce, status, text),
        });
        response.end(text);
      };
      const ok = (payload: string) =>
        reply(
          200,
          JSON.stringify({
            connectionId: input.connectionId,
            nonce,
            payload,
            status: "ok",
            userId: input.userId,
            v: 1,
          }),
        );
      if (path === "/v1/catalog") {
        ok(
          sealProviderPayload(
            input.key,
            { kind: "catalog", connectionId: input.connectionId, itemId: "", origin: "", nonce },
            catalog(),
          ),
        );
        return;
      }
      if (!control.saving) return reply(404, '{"error":"not_found"}');
      if (control.refuse) return reply(control.refuse, '{"error":"refused"}');
      if (control.down) return reply(503, '{"error":"unavailable"}');
      const seal = (requestId: string, plaintext: string) =>
        sealProviderPayload(
          input.key,
          { kind: "save", connectionId: input.connectionId, itemId: requestId, origin: "", nonce },
          plaintext,
        );
      if (path === "/v1/save" && request.method === "GET") {
        ok(seal("", JSON.stringify({ maxPending: 5, ttlMs: 900_000, v: 1 })));
        return;
      }
      if (path === "/v1/save" && request.method === "POST") {
        const sent: { payload: string; requestId: string; userId: string } = JSON.parse(body);
        if (sent.userId !== input.userId) return reply(403, '{"error":"not_available"}');
        const plaintext = openSaveRequest(
          input.key,
          { connectionId: input.connectionId, ts, nonce, requestId: sent.requestId },
          sent.payload,
        );
        const known = saves.get(sent.requestId);
        if (known && known.plaintext !== plaintext) return reply(409, '{"error":"conflict"}');
        const save = known ?? {
          requestId: sent.requestId,
          saveId: base32(8),
          plaintext,
          state: "pending" as const,
          expiresAt: Date.now() + 900_000,
        };
        saves.set(save.requestId, save);
        if (!known && control.approveOnArrival) control.approve(save.requestId);
        ok(seal(save.requestId, statusOf(save)));
        return;
      }
      const requestId = path.startsWith("/v1/save/") ? path.slice("/v1/save/".length) : "";
      const save = saves.get(requestId);
      if (!save) return reply(403, '{"error":"not_available"}');
      ok(seal(requestId, statusOf(save)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    control,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
