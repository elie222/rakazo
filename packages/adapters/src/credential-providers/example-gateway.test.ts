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
} from "./external-credentials.js";
import { parseProviderCatalog } from "./external-login-use.js";
import { providerSaveStatus, providerSaves, requestProviderSave } from "./provider-save-client.js";

// The example gateway in examples/credential-provider-gateway, answering Rakazo's own client.
const example = fileURLToPath(
  new URL("../../../../examples/credential-provider-gateway/", import.meta.url),
);
const dir = mkdtempSync(path.join(tmpdir(), "example-gateway-"));
// A copy, which the gateway reads again on every request.
const logins = path.join(dir, "logins.json");
copyFileSync(path.join(example, "logins.example.json"), logins);
const files = [
  "--logins",
  logins,
  "--pairing",
  path.join(dir, "pairing.json"),
  "--saves",
  path.join(dir, "saves.json"),
];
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

/** Runs one of the gateway's commands, answering its prompt with `answer`. */
async function command(args: string[], answer = "") {
  const run = spawn(process.execPath, [path.join(example, "gateway.ts"), ...args, ...files]);
  run.stdin.end(answer);
  expect((await once(run, "exit"))[0]).toBe(0);
}

const saveRequest = {
  bot: "bot_1",
  fields: [
    { label: "username", value: "alex@example.test", hidden: false },
    { label: "password", value: "CANARY-example-save-0001", hidden: true },
  ],
  origin: "https://shop.example.test",
  title: "Example shop",
};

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
    expect(parseProviderCatalog(opened).map(({ id, urls, code }) => ({ id, urls, code }))).toEqual([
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
      const listed = parseProviderCatalog(opened).map((item) => item.id);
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
    const answer = await ask("/v1/code", "practice-2fa", "https://authenticationtest.com");
    expect(answer.code).toMatch(/^\d{6}$/);
    expect(answer.validUntil).toBeGreaterThan(Date.now());
  });

  it("refuses a login for a bot or site its rule does not name", async () => {
    await expect(ask("/v1/fill", "example-mail", "https://mail.example.test")).rejects.toEqual(
      new CredentialProviderError("refused", 403),
    );
    await expect(
      ask("/v1/fill", "practice-login", "https://mail.example.test", "some-other-bot"),
    ).rejects.toEqual(new CredentialProviderError("refused", 403));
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

  it("holds a saved login until it is approved here, then lists and fills it", async () => {
    expect(await providerSaves(pairing)).toBe(true);
    const sent = await requestProviderSave(pairing, "save_example_1", saveRequest);
    expect(sent.state).toBe("pending");
    // The same request again is the same save.
    expect(await requestProviderSave(pairing, "save_example_1", saveRequest)).toEqual(sent);
    // Declining at the prompt leaves it waiting.
    await command(["approve", sent.saveId], "n\n");
    expect((await providerSaveStatus(pairing, "save_example_1")).state).toBe("pending");
    await command(["approve", sent.saveId], "y\n");
    const saved = await providerSaveStatus(pairing, "save_example_1");
    if (saved.state !== "saved") throw new Error(`not saved: ${saved.state}`);
    expect(saved.fields).toEqual([
      { hidden: false, label: "username" },
      { hidden: true, label: "password" },
    ]);
    const opened = await callCredentialProvider(pairing, {
      method: "GET",
      path: "/v1/catalog",
      payload: { kind: "catalog", itemId: "", origin: "" },
    });
    expect(parseProviderCatalog(opened).find((item) => item.id === saved.itemId)).toMatchObject({
      title: "Example shop",
      urls: ["https://shop.example.test"],
    });
    await expect(ask("/v1/fill", saved.itemId, "https://shop.example.test")).resolves.toMatchObject(
      {
        fields: saveRequest.fields,
      },
    );
    // Only for the bot it was saved for.
    await expect(
      ask("/v1/fill", saved.itemId, "https://shop.example.test", "some-other-bot"),
    ).rejects.toEqual(new CredentialProviderError("refused", 403));
    copyFileSync(path.join(example, "logins.example.json"), logins);
  });

  it("ends a save rejected here", async () => {
    const sent = await requestProviderSave(pairing, "save_example_2", saveRequest);
    await command(["reject", sent.saveId]);
    expect((await providerSaveStatus(pairing, "save_example_2")).state).toBe("rejected");
  });

  it("refuses a save whose title or values hold control characters", async () => {
    for (const [index, text] of ["Shop\rSite", "Shop\nSite", "Shop\u001b[2KSite"].entries()) {
      await expect(
        requestProviderSave(pairing, `save_title_${index}`, { ...saveRequest, title: text }),
      ).rejects.toEqual(new CredentialProviderError("unavailable", 400));
      const [username, password] = saveRequest.fields;
      await expect(
        requestProviderSave(pairing, `save_username_${index}`, {
          ...saveRequest,
          fields: [{ ...username!, value: text }, password!],
        }),
      ).rejects.toEqual(new CredentialProviderError("unavailable", 400));
    }
  });

  it("wipes an expired request's values from its file", async () => {
    const saves = path.join(dir, "saves.json");
    const value = "CANARY-example-expired-0001";
    const plaintext = JSON.stringify({
      ...saveRequest,
      fields: [{ ...saveRequest.fields[1]!, value }],
    });
    writeFileSync(
      saves,
      JSON.stringify([
        { requestId: "save_old", saveId: "aaaaaaaa", plaintext, state: "pending", expiresAt: 1 },
      ]),
    );
    await command(["pending"]);
    expect(readFileSync(saves, "utf8")).not.toContain(value);
    expect(JSON.parse(readFileSync(saves, "utf8"))).toMatchObject([{ state: "expired" }]);
  });

  it("does not approve a save that expired while the question was open", async () => {
    const sent = await requestProviderSave(pairing, "save_example_late", saveRequest);
    const saves = path.join(dir, "saves.json");
    const run = spawn(process.execPath, [
      path.join(example, "gateway.ts"),
      "approve",
      sent.saveId,
      ...files,
    ]);
    let asked = "";
    run.stderr.on("data", (chunk: Buffer) => {
      asked += chunk.toString();
    });
    // Starting a process can take seconds on a busy machine.
    await vi.waitFor(() => expect(asked).toContain("[y/N]"), { timeout: 10_000 });
    const stored: Array<{ requestId: string; expiresAt: number }> = JSON.parse(
      readFileSync(saves, "utf8"),
    );
    writeFileSync(
      saves,
      JSON.stringify(
        stored.map((save) =>
          save.requestId === "save_example_late" ? { ...save, expiresAt: 1 } : save,
        ),
      ),
    );
    run.stdin.end("y\n");
    await once(run, "exit");
    expect((await providerSaveStatus(pairing, "save_example_late")).state).toBe("expired");
    expect(readFileSync(logins, "utf8")).not.toContain(`saved-${sent.saveId}`);
  });

  it("adds a login once when an approval is run again", async () => {
    const sent = await requestProviderSave(pairing, "save_example_again", saveRequest);
    const id = `saved-${sent.saveId}`;
    // An earlier approval wrote the login, then stopped before ending the save.
    const file = JSON.parse(readFileSync(logins, "utf8"));
    file.logins.push({ id, title: "Example shop", fields: saveRequest.fields });
    writeFileSync(logins, JSON.stringify(file));
    await command(["approve", sent.saveId], "y\n");
    const after: { logins: Array<{ id: string }> } = JSON.parse(readFileSync(logins, "utf8"));
    expect(after.logins.filter((login) => login.id === id)).toHaveLength(1);
    expect((await providerSaveStatus(pairing, "save_example_again")).state).toBe("saved");
    copyFileSync(path.join(example, "logins.example.json"), logins);
  });

  it("still answers a save as saved once its login is deleted", async () => {
    const sent = await requestProviderSave(pairing, "save_example_deleted", saveRequest);
    await command(["approve", sent.saveId], "y\n");
    copyFileSync(path.join(example, "logins.example.json"), logins);
    expect(await providerSaveStatus(pairing, "save_example_deleted")).toMatchObject({
      state: "saved",
      itemId: `saved-${sent.saveId}`,
      fields: saveRequest.fields.map(({ hidden, label }) => ({ hidden, label })),
    });
  });
});
