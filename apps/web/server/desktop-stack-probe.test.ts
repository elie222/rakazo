import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DESKTOP_STACK_CHALLENGE_HEADER,
  DESKTOP_STACK_PROOF_HEADER,
  stackIdentityProof,
} from "@rakazo/core/node/desktop-stack-identity";
import { afterEach, describe, expect, it } from "vitest";
import { createWebServer } from "./standalone-server.js";

/**
 * The desktop app asks a loopback alias of its stack who answers there. Another server can hold
 * that address, so the app sends only a challenge: the stack, which holds the token, answers with
 * the proof of it, and a server started without the token cannot. A server that only relays the
 * question to the stack must not obtain a proof for an address that is not the stack's own.
 */
const PROBE_PATH = "/.well-known/rakazo-desktop-stack";
const TOKEN_HEADER = "x-rakazo-desktop-stack-token";
const token = "ab".repeat(32);
const challenge = "cd".repeat(32);
const IMAGE_TAG = "v1.0.0";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

/** The server the Docker and native stacks run, on IPv4 loopback. */
async function start(stackToken?: string): Promise<number> {
  const port = await startOn("127.0.0.1", stackToken);
  if (port === null) throw new Error("The web server did not start.");
  return port;
}

/**
 * That server on `host`: IPv4 loopback, or both stacks where that is `::`. Null where nothing can
 * listen on it.
 */
async function startOn(host: string, stackToken?: string): Promise<number | null> {
  const root = await mkdtemp(path.join(tmpdir(), "rakazo-desktop-stack-probe-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "dist", "assets"), { recursive: true });
  await writeFile(path.join(root, "dist", "index.html"), "<!doctype html><title>app</title>");
  await writeFile(path.join(root, "dist", "assets", "app-1.js"), "export {};");
  await writeFile(path.join(root, "dist", "build-id"), "test\n");
  const server = createWebServer(root, {
    API_PROXY_TARGET: "http://127.0.0.1:9",
    RAKAZO_HOST: "app.example.test",
    RAKAZO_IMAGE_TAG: IMAGE_TAG,
    ...(stackToken === undefined ? {} : { RAKAZO_DESKTOP_STACK_TOKEN: stackToken }),
  });
  const listening = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(0, host, () => resolve(true));
  });
  if (!listening) return null;
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return (server.address() as AddressInfo).port;
}

function get(port: number, headers: http.OutgoingHttpHeaders, host = "127.0.0.1") {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      http
        .get({ host, port, path: PROBE_PATH, headers }, (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            body += chunk;
          });
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body,
            }),
          );
        })
        .on("error", reject);
    },
  );
}

/** The stack token's own proof for `asked`, over the image and the host after the challenge. */
function proofOver(asked: string, ...bound: string[]) {
  return createHmac("sha256", token)
    .update(JSON.stringify(["rakazo-desktop-stack-identity-v2", asked, ...bound]))
    .digest("hex");
}

describe("desktop stack probe", () => {
  it("answers the stack token with the image tag, as before", async () => {
    const port = await start(token);

    const answer = await get(port, { [TOKEN_HEADER]: token });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: true, imageTag: IMAGE_TAG });
    expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).toBeUndefined();
  });

  it("still names its image to the stack token under any host and headers", async () => {
    const port = await start(token);

    const answer = await get(port, {
      [TOKEN_HEADER]: token,
      host: `127.0.0.2:${port}`,
      "x-forwarded-for": "203.0.113.9",
    });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: true, imageTag: IMAGE_TAG });
    expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).toBeUndefined();
  });

  it("answers a challenge with the proof of the stack token for the host it was asked as", async () => {
    const port = await start(token);

    const answer = await get(port, { [DESKTOP_STACK_CHALLENGE_HEADER]: challenge });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: true, imageTag: IMAGE_TAG });
    expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).toBe(
      stackIdentityProof(token, {
        challenge,
        imageTag: IMAGE_TAG,
        host: `127.0.0.1:${port}`,
      }),
    );
  });

  it("binds the proof to the host, the image and the challenge", async () => {
    const port = await start(token);

    const answer = await get(port, {
      host: `localhost:${port}`,
      [DESKTOP_STACK_CHALLENGE_HEADER]: challenge,
    });
    // The image the server runs, and the host as the URL of the address writes it.
    expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).toBe(
      proofOver(challenge, IMAGE_TAG, `localhost:${port}`),
    );
    expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).not.toBe(
      proofOver(challenge, IMAGE_TAG, `127.0.0.1:${port}`),
    );
    expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).not.toBe(
      proofOver(challenge, "v0.9.9", `localhost:${port}`),
    );
    expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).not.toBe(
      proofOver("ef".repeat(32), IMAGE_TAG, `localhost:${port}`),
    );
    // A host written with its default port is the same host.
    const byDefaultPort = await get(port, {
      host: "localhost:80",
      [DESKTOP_STACK_CHALLENGE_HEADER]: challenge,
    });
    expect(byDefaultPort.headers[DESKTOP_STACK_PROOF_HEADER]).toBe(
      proofOver(challenge, IMAGE_TAG, "localhost"),
    );
  });

  it("gives no proof to a request that a proxy forwarded", async () => {
    const port = await start(token);

    for (const name of [
      "Forwarded",
      "X-Forwarded-For",
      "X-Forwarded-Host",
      "X-Forwarded-Proto",
      "Via",
    ]) {
      const answer = await get(port, {
        [name]: "127.0.0.2",
        [DESKTOP_STACK_CHALLENGE_HEADER]: challenge,
      });
      expect(answer.status).toBe(404);
      expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).toBeUndefined();
    }
  });

  it("gives no proof when asked as another loopback address", async () => {
    const port = await start(token);

    // Only a relay sends the stack the address it was reached through on the person's computer.
    for (const host of [`127.0.0.2:${port}`, `[::1]:${port}`]) {
      const answer = await get(port, { host, [DESKTOP_STACK_CHALLENGE_HEADER]: challenge });
      expect(answer.status).toBe(404);
      expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).toBeUndefined();
    }
  });

  it("answers a listener on both stacks for the loopback address it is reached on", async ({
    skip,
  }) => {
    // Computers without IPv6 cannot hold a listener on both stacks.
    const port = await startOn("::", token);
    if (port === null) return skip();

    const overIpv4 = await get(
      port,
      { host: `127.0.0.1:${port}`, [DESKTOP_STACK_CHALLENGE_HEADER]: challenge },
      "127.0.0.1",
    );
    expect(overIpv4.headers[DESKTOP_STACK_PROOF_HEADER]).toBe(
      proofOver(challenge, IMAGE_TAG, `127.0.0.1:${port}`),
    );
    const overIpv6 = await get(
      port,
      { host: `[::1]:${port}`, [DESKTOP_STACK_CHALLENGE_HEADER]: challenge },
      "::1",
    );
    expect(overIpv6.headers[DESKTOP_STACK_PROOF_HEADER]).toBe(
      proofOver(challenge, IMAGE_TAG, `[::1]:${port}`),
    );
  });

  it("gives no proof to a challenge that is not one the desktop app generates", async () => {
    const port = await start(token);

    for (const value of ["cd", challenge.toUpperCase(), `${challenge}, ${challenge}`]) {
      const answer = await get(port, { [DESKTOP_STACK_CHALLENGE_HEADER]: value });
      expect(answer.status).toBe(404);
      expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).toBeUndefined();
    }
  });

  it("gives no proof when it was started without a stack token", async () => {
    const port = await start();

    const answer = await get(port, { [DESKTOP_STACK_CHALLENGE_HEADER]: challenge });
    expect(answer.status).toBe(404);
    expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).toBeUndefined();
  });

  it("refuses a wrong token, which no challenge replaces", async () => {
    const port = await start(token);

    const answer = await get(port, { [TOKEN_HEADER]: "ef".repeat(32) });
    expect(answer.status).toBe(404);
    expect(answer.headers[DESKTOP_STACK_PROOF_HEADER]).toBeUndefined();
  });
});
