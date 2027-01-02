import { Agent } from "node:http";
import { Duplex } from "node:stream";
import {
  DESKTOP_STACK_CHALLENGE_HEADER,
  DESKTOP_STACK_PROOF_HEADER,
  stackIdentityProof,
} from "@rakazo/core/node/desktop-stack-identity";
import { LOCAL_SIGNUP_COOKIE, localSignupKey } from "@rakazo/core/node/local-signup";
import { expect, it } from "vitest";
import { localRegistration } from "./auth.js";

const token = "ab".repeat(32);
const imageTag = "v1.2.3";
const origin = "http://127.0.0.1:45173";
const account = { email: "reader@example.test", name: "Reader", password: "example-only" };

// Exercise Node's real HTTP client over in-memory duplex streams, never a listening port.
function listener(mode: "ok" | "wrong" | "close" | "redirect") {
  const requests: string[] = [];
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  agent.createConnection = () => {
    let raw = "";
    const wire = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        raw += chunk.toString();
        const end = raw.indexOf("\r\n\r\n");
        const length = Number(/content-length: (\d+)/i.exec(raw)?.[1] ?? 0);
        callback();
        if (end === -1 || raw.length < end + 4 + length) return;
        const input = raw;
        requests.push(input);
        raw = "";
        const challenge = new RegExp(`${DESKTOP_STACK_CHALLENGE_HEADER}: ([a-f0-9]+)`, "i").exec(
          input,
        )?.[1];
        const proof =
          challenge &&
          stackIdentityProof(mode === "wrong" ? "00".repeat(32) : token, {
            challenge,
            imageTag,
            host: new URL(origin).host,
          });
        const body = JSON.stringify(
          challenge
            ? { ok: true, imageTag }
            : { passwordAuth: true, registrationOpen: true, token: "sensitive" },
        );
        const status = !challenge && mode === "redirect" ? "302 Found" : "200 OK";
        const extra = challenge
          ? `${DESKTOP_STACK_PROOF_HEADER}: ${proof}\r\n`
          : "Location: https://example.test/\r\n";
        const output = `HTTP/1.1 ${status}\r\n${extra}Connection: ${mode === "close" ? "close" : "keep-alive"}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
        queueMicrotask(() => wire.push(Buffer.from(output)));
      },
    });
    return Object.assign(wire, {
      setKeepAlive: () => wire,
      setTimeout: () => wire,
      setNoDelay: () => wire,
      unref: () => wire,
      ref: () => wire,
    });
  };
  return { requests, agent };
}

it("binds auth to the socket proving this image and sends only the scoped signup key", async () => {
  const { requests, agent } = listener("ok");
  expect(
    await localRegistration(origin, imageTag, token, account, AbortSignal.timeout(1500), agent),
  ).toBe("registered");
  expect(requests).toHaveLength(2);
  expect(requests[0]).not.toContain("Cookie:");
  expect(requests[1]).toContain("POST /api/auth/sign-up/email HTTP/1.1");
  expect(requests[1]).toContain(`${LOCAL_SIGNUP_COOKIE}=${localSignupKey(token)}`);
  expect(requests[1]).toContain(account.email);
  expect(requests.join("")).not.toContain(token);
});

it.each(["wrong", "close"] as const)("withholds signup on a %s proof connection", async (mode) => {
  const { requests, agent } = listener(mode);
  expect(
    await localRegistration(origin, imageTag, token, account, AbortSignal.timeout(1500), agent),
  ).toBe("failed");
  expect(requests).toHaveLength(1);
  expect(requests[0]).not.toContain(account.email);
  expect(requests[0]).not.toContain(LOCAL_SIGNUP_COOKIE);
});

it("does not follow a registration redirect or attach credentials to an alias", async () => {
  const redirect = listener("redirect");
  expect(
    await localRegistration(
      origin,
      imageTag,
      token,
      account,
      AbortSignal.timeout(1500),
      redirect.agent,
    ),
  ).toBe("failed");
  expect(redirect.requests).toHaveLength(2);
  const alias = listener("ok");
  expect(
    await localRegistration(
      "http://localhost:45173",
      imageTag,
      token,
      account,
      AbortSignal.timeout(1500),
      alias.agent,
    ),
  ).toBe("failed");
  expect(alias.requests).toEqual([]);
});

it("asks the proven server for registration status and rejects an unexpected image", async () => {
  const auth = listener("ok");
  expect(
    await localRegistration(
      origin,
      imageTag,
      token,
      undefined,
      AbortSignal.timeout(1500),
      auth.agent,
    ),
  ).toBe("open");
  expect(auth.requests[1]).toContain("GET /api/auth/capabilities HTTP/1.1");
  const mismatched = listener("ok");
  expect(
    await localRegistration(
      origin,
      "v2.0.0",
      token,
      account,
      AbortSignal.timeout(1500),
      mismatched.agent,
    ),
  ).toBe("failed");
  expect(mismatched.requests).toHaveLength(1);
});
