import { readFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { createServer as createTcpServer } from "node:net";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { createServer, getCACertificates, setDefaultCACertificates, TLSSocket } from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SmtpEmailProvider } from "./smtp-email.js";
import { SmtpOAuthTokens } from "./smtp-oauth.js";

/** Names 127.0.0.1 and is trusted for this file alone, so TLS is verified on both connections. */
const pem = readFileSync(
  new URL("../../object-storage/azure-blob/azure-entra-test-certificate.pem", import.meta.url),
  "utf8",
);
const trusted = getCACertificates("default");
beforeAll(() => setDefaultCACertificates([...trusted, pem]));
afterAll(() => setDefaultCACertificates(trusted));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const message = { to: "ada@example.test", subject: "Reset", text: "Use this link" };

describe("SMTP sign-in with OAuth", () => {
  it("signs in as the URL's user and reuses the token until shortly before it expires", async () => {
    await using mail = await oauthMail({ tokens: ["first", "second"] });
    vi.useFakeTimers({ toFake: ["Date"] });
    await mail.provider.send(message);
    vi.setSystemTime(Date.now() + 58 * 60_000);
    await mail.provider.send(message);
    expect(mail.signIns).toEqual(["first", "first"].map(xoauth2));
    expect(mail.tokenRequests).toEqual([
      {
        grant_type: "client_credentials",
        client_id: "client",
        client_secret: "fake/secret%",
        scope: "https://mail.example.test/.default",
      },
    ]);

    vi.setSystemTime(Date.now() + 90_000);
    await mail.provider.send(message);
    expect(mail.signIns.at(-1)).toBe(xoauth2("second"));
  });

  it("sends the token only after STARTTLS on an smtp:// URL", async () => {
    await using mail = await oauthMail({ tokens: ["good"], startTls: true });
    await mail.provider.send(message);
    expect(mail.plainLines).toEqual([expect.stringMatching(/^EHLO /), "STARTTLS"]);
    expect(mail.signIns).toEqual([xoauth2("good")]);
  });

  it.each(["535 5.7.3 Authentication unsuccessful", "334 eyJzdGF0dXMiOiI0MDEifQ=="])(
    "replaces a token refused with %s",
    async (refusal) => {
      await using mail = await oauthMail({ tokens: ["revoked", "good"], accepts: "good", refusal });
      await mail.provider.send(message);
      expect(mail.signIns).toEqual(["revoked", "good"].map(xoauth2));
    },
  );

  it("gives up when a second token is refused too", async () => {
    await using mail = await oauthMail({ tokens: ["a", "b", "c"], accepts: "none" });
    await expect(mail.provider.send(message)).rejects.toMatchObject({ responseCode: 535 });
    expect(mail.signIns).toEqual(["a", "b"].map(xoauth2));
  });

  it("retries a brief token endpoint outage", async () => {
    await using mail = await oauthMail({ tokens: [503, "good"] });
    await mail.provider.send(message);
    expect(mail.signIns).toEqual([xoauth2("good")]);
  });

  it("fails the send without quoting the response when no token is issued", async () => {
    await using denied = await oauthMail({ tokens: [401] });
    await expect(denied.provider.send(message)).rejects.toThrow(
      /^SMTP OAuth token request failed \(HTTP 401\)$/,
    );
    expect(denied.tokenRequests).toHaveLength(1);

    await using garbled = await oauthMail({ tokens: [200, 200, 200] });
    await expect(garbled.provider.send(message)).rejects.toThrow(
      /^SMTP OAuth token request failed$/,
    );
  });

  it("fails the send when the token endpoint stalls past the deadline", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    await using mail = await oauthMail({ tokens: ["stall"], onStall: () => deadline.abort() });
    await expect(mail.provider.send(message)).rejects.toThrow("SMTP OAuth token request failed");
    expect(timeout.mock.calls).toEqual([[10_000]]);
    expect(mail.tokenRequests).toHaveLength(1);
    expect(mail.signIns).toEqual([]);
  });

  it("keeps the TLS requirement and drops the secret from the URL Nodemailer gets", () => {
    const tokens = SmtpOAuthTokens.fromUrl(
      "smtp://mailbox:hidden@smtp.example.test:587?oauthTokenUrl=https://login.example.test&oauthClientId=client&requireTLS=true",
      [],
    );
    expect(tokens?.transportOptions.url).toBe(
      "smtp://mailbox@smtp.example.test:587?requireTLS=true",
    );
  });

  it.each([
    ["mailbox:hidden", "oauthClientId=client", "oauthTokenUrl"],
    ["mailbox:hidden", "oauthtokenurl=https://login.example.test", "oauthTokenUrl"],
    ["mailbox", "oauthTokenUrl=https://login.example.test&oauthClientId=client", "client secret"],
    ["mailbox:hidden", "oauthTokenUrl=http://login.example.test&oauthClientId=client", "https://"],
    [
      "mailbox:hidden%",
      "oauthTokenUrl=https://login.example.test&oauthClientId=client",
      "percent-encoded",
    ],
  ])("rejects %s with %s at startup without showing the secret", (user, query, reason) => {
    const url = `smtps://${user}@smtp.example.test?${query}`;
    const start = () => new SmtpEmailProvider({ url, from: "a@example.test" });
    expect(start).toThrow(reason);
    expect(start).not.toThrow("hidden");
  });
});

function xoauth2(token: string) {
  return Buffer.from(`user=mailbox@example.test\x01auth=Bearer ${token}\x01\x01`).toString(
    "base64",
  );
}

/**
 * A mail server that signs in only with XOAUTH2 and a token endpoint, both local and over TLS.
 * Each `tokens` entry answers one request: "stall" never does, another string issues that token,
 * and a number sends that status with a body that is not JSON. With `startTls` the mail server
 * starts in plain text, where it offers sign-in too, and records what it is sent before the upgrade.
 */
async function oauthMail(script: {
  tokens: Array<string | number>;
  accepts?: string;
  refusal?: string;
  onStall?: () => void;
  startTls?: boolean;
}) {
  const refused = "535 5.7.3 Authentication unsuccessful";
  const signIns: string[] = [];
  const tokenRequests: Array<Record<string, string>> = [];
  const plainLines: string[] = [];
  const session = (socket: Socket, encrypted: boolean) => {
    socket.on("error", () => undefined);
    const reply = (line: string) => socket.write(`${line}\r\n`);
    const signIn = (response: string) => {
      signIns.push(response);
      const accepted = !script.accepts || response === xoauth2(script.accepts);
      return accepted ? "235 ok" : (script.refusal ?? refused);
    };
    let inData = false;
    const lines = createInterface(socket).on("line", (line) => {
      if (!encrypted) plainLines.push(line);
      if (inData && line !== ".") return;
      if (line === "STARTTLS") {
        lines.close();
        reply("220 ready");
        session(new TLSSocket(socket, { isServer: true, key: pem, cert: pem }), true);
      } else if (line.startsWith("EHLO "))
        reply(`250-localhost\r\n${encrypted ? "" : "250-STARTTLS\r\n"}250 AUTH XOAUTH2`);
      else if (line.startsWith("AUTH XOAUTH2 ")) reply(signIn(line.slice(13)));
      else if (line === "") reply(refused);
      else reply(line === "DATA" ? "354 go ahead" : "250 ok");
      inData = line === "DATA";
    });
  };
  const greet = (encrypted: boolean) => (socket: Socket) => {
    socket.write("220 localhost ESMTP\r\n");
    session(socket, encrypted);
  };
  const smtp = script.startTls
    ? createTcpServer(greet(false))
    : createServer({ key: pem, cert: pem }, greet(true));
  const endpoint = createHttpsServer({ key: pem, cert: pem }, async (request, response) => {
    tokenRequests.push(Object.fromEntries(new URLSearchParams(await text(request))));
    const answer = script.tokens[tokenRequests.length - 1] ?? 500;
    if (answer === "stall") script.onStall?.();
    else if (typeof answer === "number") response.writeHead(answer).end("fake-token is not JSON");
    else response.end(JSON.stringify({ access_token: answer, expires_in: 3_600 }));
  });
  const port = async (server: typeof smtp | typeof endpoint) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  };
  const query = new URLSearchParams({
    oauthTokenUrl: `https://127.0.0.1:${await port(endpoint)}/token`,
    oauthClientId: "client",
    oauthScope: "https://mail.example.test/.default",
  });
  const provider = new SmtpEmailProvider(
    {
      url: `${script.startTls ? "smtp" : "smtps"}://mailbox%40example.test:fake%2Fsecret%25@127.0.0.1:${await port(smtp)}?${query}`,
      from: "mailbox@example.test",
    },
    { retryDelaysMs: [0, 0] },
  );
  return {
    provider,
    signIns,
    plainLines,
    tokenRequests,
    [Symbol.asyncDispose]: async () => {
      await provider.drain();
      endpoint.closeAllConnections();
      await Promise.all(
        [smtp, endpoint].map((server) => new Promise((resolve) => server.close(resolve))),
      );
    },
  };
}
