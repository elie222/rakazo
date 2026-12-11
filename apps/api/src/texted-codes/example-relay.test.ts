import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";

// The example relay in examples/texted-code-relay, which runs on its own outside the workspace.
const example = fileURLToPath(new URL("../../../../examples/texted-code-relay/", import.meta.url));
const { readText } = (await import(path.join(example, "read-text.ts"))) as {
  readText: (text: string) => { code: string; sensitive: boolean } | undefined;
};

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function scratch() {
  const dir = mkdtempSync(path.join(tmpdir(), "texted-code-relay-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { config: path.join(dir, "relay.json"), inbox: path.join(dir, "inbox.jsonl") };
}

function relay(args: string[]) {
  const child = spawn(process.execPath, [path.join(example, "relay.ts"), ...args]);
  cleanups.push(() => child.kill());
  let output = "";
  const read = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  return { child, output: () => output };
}

describe.skipIf(process.platform === "win32")("the example relay's inbox", () => {
  it("keeps an inbox someone else could read to its owner alone", async () => {
    const { inbox } = scratch();
    writeFileSync(inbox, "");
    chmodSync(inbox, 0o644);
    const { child } = relay(["text", "--inbox", inbox, "ExampleBank"]);
    child.stdin.end("Your code is 482913\n");
    expect((await once(child, "exit"))[0]).toBe(0);
    expect(statSync(inbox).mode & 0o777).toBe(0o600);
  });
});

type Window = { cardId: string; origin: string; since: string; until: string };

/** A relay serving against a local server whose card lists each wait for `release`. */
async function serving(windows: Window[]) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const relayId = "relay-test";
  const asked = deferred();
  const delivered = deferred<Record<string, unknown>>();
  let pending: { res: ServerResponse; nonce: string } | undefined;
  let asks = 0;
  const answer = (res: ServerResponse, nonce: string, json: Record<string, unknown>) => {
    const body = JSON.stringify({ relayId, ...json });
    const digest = createHash("sha256").update(body).digest("hex");
    const signature = sign(null, Buffer.from(`tcr1 res\n${nonce}\n${digest}`), privateKey);
    res.writeHead(200, {
      "content-type": "application/json",
      "x-tcr-sig": signature.toString("base64url"),
    });
    res.end(body);
  };
  const server = createServer((req, res) => {
    const nonce = String(req.headers["x-tcr-nonce"]);
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      if (req.url?.startsWith("/api/v1/texted-codes/codes")) {
        delivered.resolve(JSON.parse(body));
        return answer(res, nonce, { status: "filled" });
      }
      // Each ask for the cards is answered once the test lets it.
      pending = { res, nonce };
      asks += 1;
      asked.resolve();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const { config, inbox } = scratch();
  writeFileSync(
    config,
    JSON.stringify({
      server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      relayId,
      requestKey: randomBytes(32).toString("base64url"),
      serverKey: publicKey
        .export({ format: "der", type: "spki" })
        .subarray(12)
        .toString("base64url"),
      refKey: randomBytes(32).toString("base64url"),
    }),
  );
  const { output } = relay(["serve", "--config", config, "--inbox", inbox]);
  await asked.promise;
  return {
    output,
    delivered: delivered.promise,
    release: (json: Record<string, unknown> = { enabled: true, windows }) => {
      const ask = pending;
      pending = undefined;
      if (ask) answer(ask.res, ask.nonce, json);
    },
    /** Answers the waiting ask with `bytes` bytes, sent with no declared length. */
    flood: (bytes: number) => {
      const ask = pending;
      pending = undefined;
      ask?.res.writeHead(200, { "content-type": "application/json" });
      ask?.res.end("x".repeat(bytes));
    },
    asks: () => asks,
    text: (text: string) =>
      appendFileSync(
        inbox,
        `${JSON.stringify({ sender: "ExampleBank", text, at: new Date().toISOString() })}\n`,
      ),
  };
}

/** A card on `origin` whose code window runs from `since` to `until` from now. */
const card = (cardId: string, origin: string, since: number, until: number): Window => ({
  cardId,
  origin,
  since: new Date(Date.now() + since).toISOString(),
  until: new Date(Date.now() + until).toISOString(),
});
const MINUTE = 60_000;

describe("the example relay pairing", () => {
  it("pairs only with a server over HTTPS, or on this machine", async () => {
    const { config } = scratch();
    const { child, output } = relay(["pair", "--config", config, "http://example.test"]);
    expect((await once(child, "exit"))[0]).toBe(1);
    expect(output()).toContain("must start with https://");
  });
});

describe("the example relay serving", () => {
  it("delivers a text that came before it had the open cards", async () => {
    const relay = await serving([
      card("card-1", "https://login.example.test", -MINUTE, 10 * MINUTE),
    ]);
    // A text that could approve a payment stays on the device: it is never sent, then or later.
    relay.text("Approve the payment of 20.00 with code 735102");
    await vi.waitFor(() => expect(relay.output()).toContain("kept for you to read"), {
      timeout: 10_000,
    });
    relay.text("Your sign-in code is 482913");
    await vi.waitFor(() => expect(relay.output()).toContain("no open code card"), {
      timeout: 10_000,
    });
    relay.release();
    expect(await relay.delivered).toMatchObject({ cardId: "card-1", code: "482913" });
  }, 20_000);

  it("holds no text while texted codes are off in Labs", async () => {
    const relay = await serving([
      card("card-1", "https://login.example.test", -MINUTE, 10 * MINUTE),
    ]);
    relay.release({ enabled: false, windows: [] });
    await vi.waitFor(() => expect(relay.asks()).toBe(2), { timeout: 10_000 });
    relay.text("Your sign-in code is 482913");
    await vi.waitFor(() => expect(relay.output()).toContain("texted codes are off"), {
      timeout: 10_000,
    });
    // Turned on with a card open, it sends only what comes from then on.
    relay.release();
    await vi.waitFor(() => expect(relay.output()).toContain("open code cards: 1"), {
      timeout: 10_000,
    });
    relay.text("Your sign-in code is 625841");
    expect(await relay.delivered).toMatchObject({ cardId: "card-1", code: "625841" });
  }, 20_000);

  it("sends a site-bound code to the newest card on its host that was open for the text", async () => {
    const relay = await serving([
      card("card-older", "https://login.example.test", -14 * MINUTE, -4 * MINUTE),
      card("card-1", "https://login.example.test", -MINUTE, 10 * MINUTE),
    ]);
    relay.release();
    relay.text(["Your code is 482913", "", "@login.example.test #482913"].join("\n"));
    expect(await relay.delivered).toMatchObject({ cardId: "card-1", method: "origin_bound" });
  }, 20_000);

  it("reads no more of an answer than its limit, and asks again", async () => {
    const relay = await serving([
      card("card-1", "https://login.example.test", -MINUTE, 10 * MINUTE),
    ]);
    relay.flood(1024 * 1024);
    await vi.waitFor(() => expect(relay.output()).toContain("The answer was too large"), {
      timeout: 10_000,
    });
    await vi.waitFor(() => expect(relay.asks()).toBe(2), { timeout: 10_000 });
    relay.release();
    relay.text("Your sign-in code is 482913");
    expect(await relay.delivered).toMatchObject({ cardId: "card-1", code: "482913" });
  }, 20_000);

  it("keeps a site-bound code for a page embedded from another host", async () => {
    const relay = await serving([
      card("card-1", "https://login.example.test", -MINUTE, 10 * MINUTE),
    ]);
    relay.release();
    relay.text(
      ["Your code is 482913", "", "@login.example.test #482913 @widgets.example.test"].join("\n"),
    );
    await vi.waitFor(() => expect(relay.output()).toContain("for an embedded page"), {
      timeout: 10_000,
    });
    relay.text(["Your code is 625841", "", "@login.example.test #625841"].join("\n"));
    expect(await relay.delivered).toMatchObject({ cardId: "card-1", code: "625841" });
  }, 20_000);

  it("sends a code for a card that opened just after the text on this device's slower clock", async () => {
    const relay = await serving([
      card("card-1", "https://login.example.test", MINUTE, 11 * MINUTE),
    ]);
    relay.release();
    relay.text("Your sign-in code is 482913");
    expect(await relay.delivered).toMatchObject({ cardId: "card-1", code: "482913" });
  }, 20_000);
});

describe("the example relay reading a text", () => {
  it("does not take a warning to keep the code to yourself for a transfer", () => {
    for (const text of [
      "Your sign-in code is 482913. Do not transfer this code to anyone.",
      "482913 is your verification code. Never share this code with anyone.",
      "Login code 482913. Don't forward the code.",
      "Do not share this code. Do not transfer this code to anyone. Login code 482913",
    ])
      expect(readText(text), text).toEqual({ method: "generic", code: "482913", sensitive: false });
  });

  it("reads a code at the end of a sentence, but not one inside an amount", () => {
    expect(readText("Your code is 482913.")?.code).toBe("482913");
    expect(readText("Your code is 4829.13")).toBeUndefined();
  });

  it("still holds back a code for a transfer, warning or not", () => {
    for (const text of [
      "Code 482913 approves a transfer to a new payee. Do not share this code.",
      "Do not share this code; it approves your transfer: 482913",
      "Never share this code. Do not transfer this code. Approve the payment with 482913",
    ])
      expect(readText(text)?.sensitive, text).toBe(true);
  });
});
