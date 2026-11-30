import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DESKTOP_STACK_CHALLENGE_HEADER,
  DESKTOP_STACK_PROOF_HEADER,
  stackIdentityProof,
} from "@rakazo/core/node/desktop-stack-identity";
import type { ResolvedEndpoint } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STACK_TOKEN_FILE, STACK_WEB_URL_FILE } from "./local-stack.js";
import { stackAddressVerifier } from "./stack-identity-request.js";

const TOKEN = "ab".repeat(32);
const IMAGE = "v1.2.3";
const IP = "127.0.0.1";

function session(endpoints: ResolvedEndpoint[], proxy = "DIRECT") {
  return { resolveProxy: async () => proxy, resolveHost: async () => ({ endpoints }) };
}

describe("stackAddressVerifier", () => {
  let dir: string;
  let server: ReturnType<typeof createServer>;
  let port: number;
  const received = vi.fn();

  beforeEach(async () => {
    received.mockClear();
    dir = await mkdtemp(path.join(tmpdir(), "rakazo-alias-"));
    await writeFile(path.join(dir, STACK_TOKEN_FILE), TOKEN);
    server = createServer((request, response) => {
      received(request.headers);
      const proof = stackIdentityProof(TOKEN, {
        challenge: String(request.headers[DESKTOP_STACK_CHALLENGE_HEADER]),
        imageTag: IMAGE,
        host: String(request.headers.host),
      });
      if (proof) response.setHeader(DESKTOP_STACK_PROOF_HEADER, proof);
      response.end(JSON.stringify({ ok: true, imageTag: IMAGE }));
    });
    server.listen(0, IP);
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    server.close();
    await once(server, "close");
    await rm(dir, { recursive: true, force: true });
  });

  it("verifies the managed listener without transmitting the stack token", async () => {
    const verify = stackAddressVerifier(dir, () => session([{ address: IP, family: "ipv4" }]));

    expect(await verify(`http://localhost:${port}`, `http://${IP}:${port}`)).toBe(true);
    expect(received).toHaveBeenCalledOnce();
    expect(received.mock.calls[0]?.[0]).not.toHaveProperty("x-rakazo-desktop-stack-token");
  });

  it("verifies the recorded exact managed address on relaunch", async () => {
    const origin = `http://${IP}:${port}`;
    await writeFile(path.join(dir, STACK_WEB_URL_FILE), origin);
    const verify = stackAddressVerifier(dir, () => session([]));

    expect(await verify(origin, origin)).toBe(true);
  });

  it("leaves an existing server at the default managed address alone without a saved origin", async () => {
    const origin = `http://${IP}:${port}`;
    const verify = stackAddressVerifier(dir, () => session([]));

    expect(await verify(origin, origin)).toBe(false);
    expect(received).not.toHaveBeenCalled();
  });

  it("rejects a differently resolved address without sending it a probe", async () => {
    const verify = stackAddressVerifier(dir, () => session([{ address: "::1", family: "ipv6" }]));

    expect(await verify(`http://localhost:${port}`, `http://${IP}:${port}`)).toBe(false);
    expect(received).not.toHaveBeenCalled();
  });

  it("rejects a hostname with a second listening endpoint", async ({ skip }) => {
    const alternative = createServer();
    alternative.listen(port, "::1");
    try {
      await once(alternative, "listening");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL" || code === "EADDRINUSE")
        return skip();
      throw error;
    }
    try {
      const verify = stackAddressVerifier(dir, () =>
        session([
          { address: IP, family: "ipv4" },
          { address: "::1", family: "ipv6" },
        ]),
      );
      expect(await verify(`http://localhost:${port}`, `http://${IP}:${port}`)).toBe(false);
      expect(received).not.toHaveBeenCalled();
    } finally {
      alternative.close();
      await once(alternative, "close");
    }
  });

  it("rejects a proxied alias even if a direct probe would pass", async () => {
    const verify = stackAddressVerifier(dir, () =>
      session([{ address: IP, family: "ipv4" }], "PROXY localhost:32123"),
    );

    expect(await verify(`http://localhost:${port}`, `http://${IP}:${port}`)).toBe(false);
    expect(received).not.toHaveBeenCalled();
  });

  it("rejects a listener that answers without a valid proof", async () => {
    await writeFile(path.join(dir, STACK_TOKEN_FILE), "cd".repeat(32));
    const verify = stackAddressVerifier(dir, () => session([{ address: IP, family: "ipv4" }]));

    expect(await verify(`http://localhost:${port}`, `http://${IP}:${port}`)).toBe(false);
  });
});
