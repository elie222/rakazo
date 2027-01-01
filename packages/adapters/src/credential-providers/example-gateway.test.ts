import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ProviderPairing } from "./external-credentials.js";
import {
  CredentialProviderError,
  callCredentialProvider,
  providerPairingString,
  sealSaveLogin,
} from "./external-credentials.js";
import { parseProviderCatalog } from "./external-login-use.js";

// The example gateway in examples/credential-provider-gateway, answering Rakazo's own client.
const example = fileURLToPath(
  new URL("../../../../examples/credential-provider-gateway/", import.meta.url),
);
const dir = mkdtempSync(path.join(tmpdir(), "example-gateway-"));
// A copy, which the gateway reads again on every request.
const logins = path.join(dir, "logins.json");
copyFileSync(path.join(example, "logins.example.json"), logins);
const files = ["--logins", logins, "--pairing", path.join(dir, "pairing.json")];
const pairing: ProviderPairing = {
  connectionId: "conn_example",
  userId: "user_example",
  origin: "",
  key: randomBytes(32),
};
let server: ChildProcess | undefined;

function ask(path: "/v1/fill" | "/v1/code", itemId: string, origin: string, botId = "bot_1") {
  const body = {
    requestId: "req_1",
    userId: pairing.userId,
    botId,
    runId: "run_1",
    itemId,
    origin,
  };
  return callCredentialProvider(pairing, {
    method: "POST",
    path,
    body: JSON.stringify(body),
    payload: { kind: path === "/v1/fill" ? "fill" : "code", itemId, origin },
  }).then((opened) => JSON.parse(opened ?? ""));
}

beforeAll(async () => {
  const pair = spawn(process.execPath, [path.join(example, "gateway.ts"), "pair", ...files]);
  pair.stdin.end(`${providerPairingString(pairing)}\n`);
  expect((await once(pair, "exit"))[0]).toBe(0);
  server = spawn(process.execPath, [
    path.join(example, "gateway.ts"),
    "serve",
    "--port",
    "0",
    "--saves",
    ...files,
  ]);
  let output = "";
  server.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  pairing.origin = await vi.waitFor(() => {
    const origin = output.match(/on (http:\/\/127\.0\.0\.1:\d+)\./)?.[1];
    if (!origin) throw new Error(`gateway not listening yet: ${output}`);
    return origin;
  });
});

afterAll(() => {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
});

describe("example credential provider gateway", () => {
  it("lists only allowed logins, without values", async () => {
    const opened = await callCredentialProvider(pairing, {
      method: "GET",
      path: "/v1/catalog",
      payload: { kind: "catalog", itemId: "", origin: "" },
    });
    expect(opened).not.toContain("SuperSecretPassword!");
    expect(parseProviderCatalog(opened).saves).toBe(true);
    expect(
      parseProviderCatalog(opened).items.map(({ id, urls, code }) => ({ id, urls, code })),
    ).toEqual([
      { id: "practice-login", urls: ["https://the-internet.herokuapp.com"], code: undefined },
      { id: "practice-2fa", urls: ["https://authenticationtest.com"], code: true },
      { id: "example-mail", urls: ["https://mail.example.test"], code: undefined },
    ]);
  });

  it("lists only the first logins that fit the answer the client reads", async () => {
    const ids = Array.from({ length: 500 }, (_, index) => `login-${index}`);
    writeFileSync(
      logins,
      JSON.stringify({
        logins: ids.map((id) => ({
          id,
          title: "t".repeat(200),
          fields: [{ label: "password", value: "x", hidden: true }],
        })),
        allow: ids.map((id) => ({ login: id, sites: [`https://${id}.example.test`], bots: "any" })),
      }),
    );
    try {
      const opened = await callCredentialProvider(pairing, {
        method: "GET",
        path: "/v1/catalog",
        payload: { kind: "catalog", itemId: "", origin: "" },
      });
      const listed = parseProviderCatalog(opened).items.map((item) => item.id);
      expect(listed.length).toBeGreaterThan(100);
      expect(listed).toEqual(ids.slice(0, listed.length));
    } finally {
      copyFileSync(path.join(example, "logins.example.json"), logins);
    }
  });

  it("fills an allowed login for its site", async () => {
    const origin = "https://the-internet.herokuapp.com";
    await expect(ask("/v1/fill", "practice-login", origin)).resolves.toEqual({
      fields: [
        { label: "username", value: "tomsmith", hidden: false },
        { label: "password", value: "SuperSecretPassword!", hidden: true },
      ],
      itemId: "practice-login",
      origin,
      requestId: "req_1",
    });
  });

  it("makes the current authenticator code", async () => {
    // The code may run out while the answer is on its way, so compare with the time of asking.
    const askedAt = Date.now();
    const answer = await ask("/v1/code", "practice-2fa", "https://authenticationtest.com");
    expect(answer.code).toMatch(/^\d{6}$/);
    expect(answer.validUntil).toBeGreaterThan(askedAt);
  });

  it("refuses a login for a bot or site its rule does not name", async () => {
    await expect(ask("/v1/fill", "example-mail", "https://mail.example.test")).rejects.toEqual(
      new CredentialProviderError("refused"),
    );
    await expect(
      ask("/v1/fill", "practice-login", "https://mail.example.test", "some-other-bot"),
    ).rejects.toEqual(new CredentialProviderError("refused"));
  });

  it("saves a bot's new login and fills it for that bot on that site only", async () => {
    const origin = "https://signup.example.test";
    const fields = [
      { label: "Username", value: "new-user", hidden: false },
      { label: "Password", value: "generated-secret", hidden: true },
    ];
    try {
      const opened = await callCredentialProvider(pairing, {
        method: "POST",
        path: "/v1/save",
        body: (nonce) =>
          JSON.stringify({
            botId: "bot_1",
            login: sealSaveLogin(
              pairing.key,
              { connectionId: pairing.connectionId, origin, requestId: "save_1", nonce },
              JSON.stringify({ fields, title: "Signup" }),
            ),
            origin,
            requestId: "save_1",
            runId: "run_1",
            userId: pairing.userId,
          }),
        payload: { kind: "save", itemId: "", origin },
      });
      const { itemId, requestId } = JSON.parse(opened ?? "");
      expect(requestId).toBe("save_1");
      await expect(ask("/v1/fill", itemId, origin)).resolves.toMatchObject({ fields });
      await expect(ask("/v1/fill", itemId, origin, "bot_2")).rejects.toEqual(
        new CredentialProviderError("refused"),
      );
    } finally {
      copyFileSync(path.join(example, "logins.example.json"), logins);
    }
  });

  it("does not write through a planted file beside the logins", async () => {
    const origin = "https://signup.example.test";
    const planted = `${logins}.tmp`;
    writeFileSync(planted, "keep-me");
    try {
      const opened = await callCredentialProvider(pairing, {
        method: "POST",
        path: "/v1/save",
        body: (nonce) =>
          JSON.stringify({
            botId: "bot_1",
            login: sealSaveLogin(
              pairing.key,
              { connectionId: pairing.connectionId, origin, requestId: "save_1", nonce },
              JSON.stringify({
                fields: [{ label: "Username", value: "new-user", hidden: false }],
                title: "Signup",
              }),
            ),
            origin,
            requestId: "save_1",
            runId: "run_1",
            userId: pairing.userId,
          }),
        payload: { kind: "save", itemId: "", origin },
      });
      expect(JSON.parse(opened ?? "").requestId).toBe("save_1");
      expect(readFileSync(planted, "utf8")).toBe("keep-me");
    } finally {
      rmSync(planted, { force: true });
      copyFileSync(path.join(example, "logins.example.json"), logins);
    }
  });

  it("refuses everything while a rule names its bots in another shape", async () => {
    const origin = "https://the-internet.herokuapp.com";
    writeFileSync(
      logins,
      JSON.stringify({
        logins: [
          {
            id: "practice-login",
            title: "Practice",
            fields: [{ label: "u", value: "x", hidden: false }],
          },
        ],
        allow: [{ login: "practice-login", sites: [origin], bots: "bot_12" }],
      }),
    );
    try {
      await expect(ask("/v1/fill", "practice-login", origin, "bot_1")).rejects.toBeInstanceOf(
        CredentialProviderError,
      );
    } finally {
      copyFileSync(path.join(example, "logins.example.json"), logins);
    }
    await expect(ask("/v1/fill", "practice-login", origin, "bot_1")).resolves.toMatchObject({
      itemId: "practice-login",
    });
  });
});
